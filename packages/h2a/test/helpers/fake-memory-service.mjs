// Isolated stand-in for the deployed memory service (MEM-C2 tests only).
//
// It runs as its OWN process over a durable JSON file, so a "mesh restart" is a
// real process death followed by a new process reading what was committed.
// Wire shapes follow the published contracts: the six `engram_memory_*` inputs
// and their result envelope, the closed `sentropic.h2a.session` carrier, the
// host-built `SessionContextBindingV1` and the session-front ingest input.
// Every principal, workspace and text in here is fictitious.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const SESSION_META_KEY = "sentropic.h2a.session";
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

function serve(storePath) {
  const state = existsSync(storePath)
    ? JSON.parse(readFileSync(storePath, "utf8"))
    : { generation: 0, enrolled: {}, audit: [], sessions: {}, events: {}, candidates: {}, keys: {}, sequence: 0 };
  state.generation += 1;
  const commit = () => {
    writeFileSync(`${storePath}.next`, JSON.stringify(state));
    renameSync(`${storePath}.next`, storePath);
  };
  commit();
  const ok = value => ({ ok: true, output: { schema_version: 1, value }, auditId: "audit-fixture", redactionClass: "high" });
  const refuse = code => ({ ok: false, auditId: "audit-fixture", redactionClass: "high", error: { code, message: "fixture refusal", retriable: false } });
  const scopeOf = who => `${who.tenant}/${who.workspace}`;

  /** The host builds the binding from the verified principal and the closed carrier. */
  function bind(principal, who, meta) {
    const carrier = meta?.[SESSION_META_KEY];
    if (!who || !closed(carrier, ["sessionPseudoId", "derivedWorktreeId"]) || !/^wt:[0-9a-f]{64}$/.test(carrier.derivedWorktreeId)) return undefined;
    const noted = state.sessions[carrier.sessionPseudoId];
    if (noted !== undefined && noted !== principal) return undefined;
    if (noted === undefined) { state.sessions[carrier.sessionPseudoId] = principal; commit(); }
    return {
      tenant_id: who.tenant, workspace_id: who.workspace, derived_worktree_id: carrier.derivedWorktreeId,
      session_pseudo_id: carrier.sessionPseudoId, reader_is_local: false, reader_content_authorized: false
    };
  }
  const recordOf = entry => ({
    record_id: entry.record_id, schema_version: 2, purpose_ref: entry.payload.purpose_ref, components: entry.payload.components,
    primary_component_id: entry.payload.primary_component_id, primary_event: entry.payload.primary_event,
    citations: entry.payload.citations, recorded_at: entry.recorded_at, record_digest: entry.record_digest
  });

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
      return ok({ records, rank_receipt: { profile: "offline_lexical_v1" }, response_digest: sha256(JSON.stringify(records)) });
    },
    engram_memory_get(who, args) {
      if (!closed(args, ["record_id", "purpose_ref"], ["max_packet_bytes"])) return refuse("INVALID_SCHEMA");
      const entry = Object.values(state.candidates).find(item => item.record_id === args.record_id);
      if (!entry || entry.scope !== scopeOf(who) || entry.state !== "accepted_current") return refuse("NOT_FOUND");
      return ok({ record: recordOf(entry), redacted_fields: [], redaction_receipt_digest: sha256("none"), packet_digest: sha256(entry.record_id) });
    },
    engram_memory_withdraw(who, args) {
      const entry = state.candidates[args?.candidate_id];
      if (!closed(args, ["candidate_id", "idempotency_key", "reason_ref"])) return refuse("INVALID_SCHEMA");
      if (!entry || entry.scope !== scopeOf(who)) return refuse("NOT_FOUND");
      // Published contract: withdraw only leaves `pending`.
      if (entry.state !== "pending") return refuse("ILLEGAL_TRANSITION");
      entry.state = "withdrawn"; commit();
      return ok({ receipt: { operation: "withdraw", from_state: "pending", to_state: "withdrawn" }, replayed: false, key_destruction: "complete" });
    },
    engram_memory_forget(who, args) {
      const entry = Object.values(state.candidates).find(item => item.record_id === args?.record_id);
      if (!closed(args, ["record_id", "idempotency_key", "reason_ref"])) return refuse("INVALID_SCHEMA");
      if (!entry || entry.scope !== scopeOf(who)) return refuse("NOT_FOUND");
      const from_state = entry.state;
      entry.state = "tombstoned"; commit();
      return ok({ receipt: { operation: "tombstone", from_state, to_state: "tombstoned" }, replayed: false, projection_invalidation: "complete" });
    }
  };

  const methods = {
    status: () => ({ pid: process.pid, generation: state.generation, events: state.events, audit: state.audit }),
    resolveSession({ principal, meta }) {
      const who = PRINCIPALS[principal];
      const binding = bind(principal, who, meta);
      return binding ? { binding, enrollment: { enrolled: state.enrolled[scopeOf(who)] === true, workspace_id: who.workspace } } : null;
    },
    callTool({ principal, meta, name, args }) {
      const who = PRINCIPALS[principal];
      if (!bind(principal, who, meta) || !tools[name]) return refuse("UNAUTHORIZED");
      if (!state.enrolled[scopeOf(who)]) return refuse("CAPABILITY_UNAVAILABLE");
      return tools[name](who, args);
    },
    ingest({ principal, meta, input }) {
      const who = PRINCIPALS[principal];
      const binding = bind(principal, who, meta);
      if (!binding || !state.enrolled[scopeOf(who)]) throw Object.assign(new Error("refused"), { code: "unauthorized" });
      if (!closed(input, ["citation", "metamodelClass", "payloadDigestSha256", "idempotencyKey"], ["transcriptUtf8"]) ||
          input.citation.sessionId !== binding.session_pseudo_id || sha256(input.transcriptUtf8) !== input.citation.contentDigest) {
        throw Object.assign(new Error("invalid"), { code: "invalid_schema" });
      }
      state.events[input.idempotencyKey] ??= { commitId: `commit-${++state.sequence}`, citation: input.citation };
      commit();
      const event = state.events[input.idempotencyKey];
      return { commitId: event.commitId, journalCursor: String(state.sequence), citation: event.citation, degraded: false, pendingOutboxUnits: 0 };
    },
    // Outside the agent surface: the owner's audited opt-in, and the reviewer's decision.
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
        recorded_at: "2026-12-15T22:00:00.000Z", record_digest: sha256(candidateId) });
      commit();
      return { status: "accepted", candidate_id: candidateId, record_id: entry.record_id, decision_receipt_digest: sha256(`admit:${candidateId}`) };
    }
  };

  createInterface({ input: process.stdin }).on("line", line => {
    const { id, method, params } = JSON.parse(line);
    let reply;
    try { reply = { id, result: methods[method](params ?? {}) ?? null }; }
    catch (error) { reply = { id, error: { code: error.code ?? "internal" } }; }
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
      if (reply.error) waiter.reject(Object.assign(new Error("memory service refusal"), { code: reply.error.code }));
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
        resolveSession: ({ meta }) => { calls.push("resolveSession"); return request("resolveSession", { principal, meta }); },
        callTool: (name, args, { meta }) => { calls.push(name); return request("callTool", { principal, meta, name, args }); },
        ingest: (input, { meta }) => { calls.push("ingest"); return request("ingest", { principal, meta, input }); }
      };
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) serve(process.argv[2]);

import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMcpServer, runCli, createEnvelope, signEnvelope } from "../../dist/index.js";

export const source = "claude:graphlm:aaaaaaaaaaaa", swarm = "codex:swarm:bbbbbbbbbbbb", muse = "muse:ember:cccccccccccc";
export const launch = { agent: source, cli: "muse", model: "muse-ember-1.1", effort: "xhigh" };
export const scope = "ws:" + "1".repeat(64);
export function fixture() {
  const root = join(tmpdir(), randomUUID()), path = join(root, "repo");
  const binding = { repoMainRoot: path, targetReal: path, workspaceId: scope, localCloneKey: "clone:one", gitCommonDir: path + "/.git", legacyWorkspaceId: "ws:legacy" };
  const clock = { now: Date.parse("2026-12-16T12:00:00Z") };
  const sessions = [source, swarm, muse].map(instance => ({
    sessionId: randomUUID(), instance, host: instance.split(":")[0], state: "live", workspace: { id: scope, path },
    heartbeatAt: new Date(clock.now).toISOString(), launchContext: { nativePty: { session: instance }, command: instance === muse ? "muse --model muse-ember-1.1 --effort xhigh" : "claude" }
  }));
  const rows = sessions.map(({instance}) => ({ instance, id: instance, roles: [instance === swarm ? "CONTROL" : "AGENTS"], scopes: [scope] }));
  const grants = [], messages = [], effects = [];
  const keys = Object.fromEntries(rows.map(({instance}) => [instance, generateKeyPairSync("ed25519", {
    publicKeyEncoding: { format: "pem", type: "spki" }, privateKeyEncoding: { format: "pem", type: "pkcs8" }
  })]));
  const store = { paths: { root }, listInstances: () => rows, listOrgMembership: () => grants,
    listInstanceKeys: instance => [keys[instance].publicKey] };
  const election = { conductor: source, claimedBy: source, candidates: [] };
  const deps = {
    store, now: () => clock.now, presence: () => sessions, alive: () => true, bind: () => binding,
    elect: () => election, key: instance => keys[instance].privateKey,
    send: (_, signer, args) => {
      effects.push(args);
      const envelope = signEnvelope(createEnvelope({ id: "env:send:" + randomUUID(), type: "event",
        actor: { instance: signer.instance, role: "AGENTS", scope }, target: { instance: args.to },
        body: { kind: "message", topic: "MESSAGE", text: args.message }, createdAt: new Date(clock.now).toISOString()
      }), { by: signer.instance, privateKeyPem: signer.privateKeyPem });
      messages.push(envelope);
      return { envelope };
    }
  };
  const env = { H2A_SESSION_CLASS: "human" };
  async function cli(actor, input, extra = []) {
    let stdout = "", stderr = "";
    const { agent, ...flags } = input;
    const args = ["agent", "switch", agent, ...Object.entries(flags).flatMap(([k,v]) => ["--" + k,v]), ...extra];
    const code = await runCli(args, { stdout: { write: s => stdout += s }, stderr: { write: s => stderr += s } },
      { env: { ...env, H2A_INSTANCE: actor }, agentSwitch: { ...deps, owns: s => s.instance === actor } });
    return { code, stdout, stderr, value: stdout && JSON.parse(stdout) };
  }
  function server(actor, overrides = {}) {
    const identity = { state: "identity_ready", instance: actor, signingAvailable: true, sessionId: sessions.find(s => s.instance === actor)?.sessionId };
    const result = createMcpServer({ root, store, focusEnv: env, agentSwitch: deps,
      identity: { status: () => identity, retry: () => false }, sendContext: { instance: actor, privateKeyPem: keys[actor].privateKey }, ...overrides });
    result.sessions.list = () => sessions;
    return result;
  }
  const mcp = (actor, input, overrides) => server(actor, overrides).callTool("h2a_agent_switch", input);
  return { root, env, rows, grants, messages, effects, deps, sessions, election, clock, binding, keys, cli, mcp, server };
}

export function runtimeFixture() {
  const f = fixture(), id = randomUUID(), at = new Date(f.clock.now - 10_000).toISOString();
  const claims = [{ instance: source, at }];
  const registry = f.sessions.map(s => ({ id: s.instance, tmuxSession: s.launchContext.nativePty.session,
    kind: "local-native", sessionClass: "human", tool: s.host, cwd: f.binding.repoMainRoot,
    model: s.instance === muse ? launch.model : "opus", effort: launch.effort }));
  const template = readFileSync(new URL("../../../../docs/handover/template.md", import.meta.url), "utf8");
  const handover = (from, ref, uuid, to = "muse", model = launch.model) => template
    .replace("example-handover-001", uuid).replace("example-source-instance", from)
    .replace("example-source-run", from).replace("example-claim-ref", ref)
    .replace("example-workspace", scope).replace("target_profile: muse", "target_profile: " + to)
    .replace("target_model: muse-ember-1.1", "target_model: " + model)
    .replaceAll("2026-01-01T00:00:00Z", new Date(f.clock.now).toISOString());
  const doc = { text: handover(source, at, id) };
  const launched = [], checks = [], reads = [];
  const run = args => {
    launched.push(args);
    return { state: "started", session: { id: args.name, model: launch.model, effectiveModel: "unknown",
      profile: "muse", background: true, mode: "interactive", workspace: f.binding.repoMainRoot } };
  };
  Object.assign(f.deps, {
    active: () => claims, registry: () => ({ state: "ok", entries: registry }), file: () => Buffer.from(doc.text),
    inbox: (_, args) => {
      reads.push(args);
      return { envelopes: f.messages.filter(e => e.target.instance === args.instance) };
    },
    run, eligible: (...args) => { checks.push(args); return { ok: true }; }
  });
  const offer = () => f.mcp(source, { agent: source, to: muse, handover: id });
  const ready = () => f.mcp(muse, { agent: muse, ready: f.messages[0].id });
  return { ...f, id, launched, registry, doc, claims, reads, checks, handover, offer, ready };
}

export function governanceFixture() {
  const f = runtimeFixture(), writes = [], reads = [];
  const events = [{ ...f.claims[0], type: "claim", workspaceId: scope, gitCommonDir: f.binding.gitCommonDir }];
  const elect = options => {
    reads.push(options);
    return { ...f.election };
  };
  function write(type, args, options) {
    const { instance } = args;
    writes.push({ type, args, options });
    const at = new Date(++f.clock.now).toISOString();
    events.push({ type, workspaceId: scope, instance, at, gitCommonDir: f.binding.gitCommonDir });
    const next = type === "claim" ? instance : null;
    f.claims.splice(0, f.claims.length, ...(next ? [{ instance, at }] : []));
    Object.assign(f.election, { conductor: next, claimedBy: next });
    return { ...f.election };
  }
  Object.assign(f.deps, {
    events: () => events, elect, lookup: (_, args) => elect(args),
    release: (_, args) => write("release", args),
    claim: (_, args, options) => write("claim", args, options)
  });
  function reply(actor, to, body) {
    f.deps.send(null, { instance: actor, privateKeyPem: f.keys[actor].privateKey },
      { to, message: JSON.stringify(body), backend: "local" });
    return f.messages.at(-1).id;
  }
  const turn = (actor, action, ref = f.messages.at(-1).id) => f.mcp(actor, { agent: actor, [action]: ref });
  const last = () => f.messages.at(-1).id;
  return { ...f, writes, events, electionReads: reads, reply, turn, last };
}

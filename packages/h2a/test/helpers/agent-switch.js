import { generateKeyPairSync, randomUUID } from "node:crypto";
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
  const env = { H2A_SESSION_CLASS: "agent" };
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

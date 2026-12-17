import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { H2ASession } from "../session.js";
import { createLocalStore, canonicalAddress, type LocalStore } from "./local-files/index.js";
import { listPresence, localSessionOwner, hasLivePresenceOwner } from "./local-files/presence.js";
import { readTrustMachineId, resolveLocalRepoBinding } from "./onboarding-core.js";
import { observeProcess } from "./handover/admission.js";
import { CHILD_MARKERS } from "./trust/role-proof.js";
import { identityKeyPaths } from "./identity/live.js";
import { ownerOperatorKeyId, verifyOperatorPossession } from "./identity/operator-grant.js";
import type { QuarantineCaller } from "./identity/quarantine-grant.js";
import { conductorFor } from "./governance/conductor.js";
import { handleSend } from "./mcp/handlers.js";
export interface SwitchDeps {
  store?: LocalStore; now?: () => number; presence?: typeof listPresence; owns?: (s: H2ASession) => boolean;
  alive?: (s: H2ASession) => boolean; key?: (instance: string) => string; send?: typeof handleSend;
  bind?: (path: string) => ReturnType<typeof resolveLocalRepoBinding>; elect?: typeof conductorFor;
}
const full = /^[\w.-]+:[^~:\s/]+:[a-f0-9]{12}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function decode(raw: Record<string, unknown> | string[]) {
  const args: Record<string, unknown> = Array.isArray(raw) ? { agent: raw[0] } : raw;
  if (Array.isArray(raw)) for (let i = 1; i < raw.length; i += 2) {
    const key = raw[i].slice(2);
    if (!raw[i].startsWith("--") || key in args) return;
    args[key] = raw[i+1];
  }
  if (Object.keys(args).some(k => /\s/.test(k)) || !Object.values(args).every(v => typeof v === "string" && v)) return;
  const a = args as Record<string,string>, form = Object.keys(a).sort().join(" ");
  if (!full.test(a.agent) || (a.handover && !uuid.test(a.handover))) return;
  if (/^agent (handover )?to$/.test(form) && full.test(a.to) && a.to !== a.agent) return a;
  if (/^agent cli effort (handover )?model$/.test(form) && a.cli === "muse" && a.model === "muse-ember-1.1" && a.effort === "xhigh") return a;
  if (/^agent (claim|ready|release)$/.test(form) && /^env:send:[a-f0-9-]{36}$/.test(a.claim || a.ready || a.release)) return a;
}
function requireProof(value: unknown, reason: string): asserts value { if (!value) throw new Error(reason); }
export async function switchAgent(raw: Parameters<typeof decode>[0], root: string, d: SwitchDeps = {}, env: NodeJS.ProcessEnv = process.env,
  caller?: () => QuarantineCaller | undefined) {
  const a = caller && Array.isArray(raw) ? undefined : decode(raw);
  if (!a) return { error: "Invalid agent switch form", exit: 1 };
  try {
    const store = d.store ?? createLocalStore({ root, initialize: false }), now = (d.now ?? Date.now)();
    const sessions = (d.presence ?? listPresence)(root, { sweep: false, now }), rows = store.listInstances();
    function party(instance: string) {
      const matches = sessions.filter(s => canonicalAddress(s.instance) === canonicalAddress(instance)), s = matches[0];
      requireProof(full.test(instance) && matches.length === 1 && s.instance === instance && s.state === "live" && s.mirroredAt === undefined &&
        now - Date.parse(s.heartbeatAt) <= 90_000 && Date.parse(s.heartbeatAt) <= now && rows.some(r => r.instance === instance) &&
        (d.alive?.(s) ?? (hasLivePresenceOwner(s) && s.pid && s.startTime !== undefined && observeProcess(s.pid).startTime === s.startTime)), "Unverified local session");
      return s;
    }
    const own = caller ? [] : sessions.filter(d.owns ?? localSessionOwner(env)), auth = caller?.();
    const actor = auth?.signer.instance ?? (own.length === 1 ? own[0].instance : "");
    const self = party(actor), source = party(a.agent), target = a.to ? party(a.to) : undefined;
    requireProof((caller ? auth?.sessionId === self.sessionId : !env.H2A_INSTANCE || env.H2A_INSTANCE === actor) &&
      env.H2A_SESSION_CLASS !== "background" && !CHILD_MARKERS.some(k => env[k]?.trim()), "Ineligible caller");
    const signer = auth?.signer ?? { instance: actor, privateKeyPem: d.key?.(actor) ?? readFileSync(identityKeyPaths(root, actor).privateKeyPath, "utf8") };
    verifyOperatorPossession(a, signer, ownerOperatorKeyId(signer.privateKeyPem), store.listInstanceKeys(actor));
    const path = source.workspace?.path, binding = path && (d.bind ? d.bind(path) : resolveLocalRepoBinding(path, readTrustMachineId() ?? "", env));
    requireProof(binding && !binding.isLinkedWorktree && path === binding.repoMainRoot && binding.workspaceId === source.workspace?.id, "Expected main clone");
    const { workspaceId, gitCommonDir, localCloneKey } = binding;
    requireProof(!sessions.some(s => s.mirroredAt === undefined && s.workspace?.id === workspaceId && s.workspace.path !== path), "Ambiguous clone");
    requireProof(target ? (target.workspace?.id === workspaceId && target.workspace.path === path &&
      ((source.host === "claude" && target.host === "muse") || (source.host === "muse" && target.host === "claude"))) : source.host === "claude", "Unexpected receiver");
    const elected = (d.elect ?? conductorFor)({ root, workspaceId, gitCommonDir, now });
    requireProof(elected.conductor === a.agent && elected.claimedBy === a.agent, "No incumbent proof");
    const control = () => rows.some(r => r.instance === actor && r.roles.length === 1 && r.roles[0] === "CONTROL" && r.scopes.includes(workspaceId)) ||
      store.listOrgMembership().some(g => g.instance === actor && g.role === "CONTROL" && g.scope === workspaceId);
    requireProof(!a.handover && !a.ready && !a.release && !a.claim && (actor === a.agent || control()), "Only scoped opening requests are allowed");
    const id = randomUUID(), file = join(path, ".h2a", "handovers", id, "handover.md");
    const result = { id, phase: "PREPARE", holder: a.agent, source: a.agent, target: a.to ?? a.cli, run: null,
      evidence: [] as string[], next: a.agent + " accept or decline, pause and prepare " + file };
    if (actor !== a.agent) {
      const message = JSON.stringify({ ...a, id, phase: "REQUEST", workspaceId, localCloneKey, session: source.sessionId, initiator: self.sessionId });
      const sent = await (d.send ?? handleSend)(store, signer, { to: a.agent, message, backend: "local" });
      requireProof("envelope" in sent && sent.envelope, "Request delivery uncertain");
      result.evidence.push((sent.envelope as {id:string}).id);
    }
    return result;
  } catch (e) {
    return { error: (e as Error).message, exit: (e as NodeJS.ErrnoException).code?.startsWith("E") ? 3 : 2 };
  }
}

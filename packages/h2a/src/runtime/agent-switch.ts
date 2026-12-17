import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { H2ASession } from "../session.js";
import { createLocalStore, canonicalAddress, type LocalStore } from "./local-files/index.js";
import { listPresence, localSessionOwner, hasLivePresenceOwner } from "./local-files/presence.js";
import { runScrubbedGitSync, readTrustMachineId, resolveLocalRepoBinding } from "./onboarding-core.js";
import { observeProcess } from "./handover/admission.js";
import { CHILD_MARKERS } from "./trust/role-proof.js";
import { identityKeyPaths } from "./identity/live.js";
import { ownerOperatorKeyId, verifyOperatorPossession } from "./identity/operator-grant.js";
import type { QuarantineCaller } from "./identity/quarantine-grant.js";
import { conductorFor } from "./governance/conductor.js";
import type { H2AEnvelope } from "../types.js";
import { verifyEnvelopeSignature } from "../envelope.js";
import { activeConductorClaims } from "./governance/claims.js";
import { checkConductorClaim, handleInbox, handleSend } from "./mcp/handlers.js";
export interface SwitchDeps {
  tracked?: (path: string, file: string) => boolean;
  file?: (path: string) => Buffer; inbox?: typeof handleInbox; signal?: AbortSignal;
  active?: typeof activeConductorClaims; eligible?: typeof checkConductorClaim;
  registry?: typeof import("@sentropic/h2a-runtime").readTempAuditRegistry;
  run?: (args: Record<string, unknown>) => unknown;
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
function readPrivate(path: string, file: string, tracked?: SwitchDeps["tracked"]) {
  const st = lstatSync(file), dir = lstatSync(join(file, ".."));
  requireProof(st.isFile() && st.size <= 16384 && realpathSync(file) === file && st.nlink === 1 &&
    [st, dir].every(s => s.uid === process.getuid?.() && !(s.mode & 0o077)), "Expected a private, confined regular file");
  const git = tracked ? undefined : runScrubbedGitSync(path, ["ls-files", "--", file]);
  requireProof(tracked ? !tracked(path,file) : git?.status === 0 && !git.stdout, "Handover must be untracked");
  return readFileSync(file);
}
function inspect(bytes: Buffer, expected: Record<string,string>, now: number) {
  const text = new TextDecoder("utf8", { fatal: true }).decode(bytes), lines = text.replace(/\n$/, "").split("\n");
  const fields = "format handover_id role_id source_instance source_run source_claim_ref target_profile target_model scope created_at cutoff_at revision previous_handover coverage".split(" ");
  const meta = Object.fromEntries(fields.map((k,i) => {
    const line = lines[i+1], value = line?.slice(k.length + 2);
    requireProof(line?.startsWith(k + ": ") && value?.trim() && (!Object.hasOwn(expected,k) || expected[k] === value), "Invalid handover " + k);
    return [k,value];
  }));
  const headings = "Mandate|Owner decisions|Current state|Active lanes|Dependencies|Open decisions and blockers|Next actions|Operating loop|Ownership and recovery|Evidence|Coverage and omissions".split("|");
  const sections = lines.filter(l => l.startsWith("## ")), budgets = [3,6,6,12,8,6,5,5,5,32,5];
  const entries = text.split(/^## .+$/m).slice(1).map(section => section.trim().split("\n").filter(l => l.trim()));
  requireProof(entries.every((rows,i) => rows.length && rows.length <= budgets[i] && rows.every(l => Buffer.byteLength(l) <= 320)), "Invalid section size");
  requireProof(bytes.length <= 16384 && lines.length <= 120 && !text.includes("\r") && lines[0] === "---" && lines[15] === "---" &&
    sections.length === 11 && headings.every((h,i) => sections[i] === "## " + (i+1) + ". " + h) &&
    Date.parse(meta.cutoff_at) <= Date.parse(meta.created_at) && Date.parse(meta.created_at) <= now && /^[1-9]\d*$/.test(meta.revision) &&
    (meta.revision === "1" ? meta.previous_handover === "NONE" : uuid.test(meta.previous_handover) && meta.previous_handover !== meta.handover_id), "Invalid v1 handover");
  return { digest: createHash("sha256").update(bytes).digest("hex"), cutoff: meta.cutoff_at, run: meta.source_run };
}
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
    const self = party(actor);
    function inbox(instance: string) {
      const read = (d.inbox ?? handleInbox)(store, { action: "read", instance });
      requireProof("envelopes" in read && Array.isArray(read.envelopes), "Inbox unavailable");
      return read.envelopes as H2AEnvelope<{text:string}>[];
    }
    function signed(e: ReturnType<typeof inbox>[number], by: string, to: string) {
      return e.actor.instance === by && e.target?.instance === to &&
        store.listInstanceKeys(by).some(key => verifyEnvelopeSignature(e, key, { by }));
    }
    function receive(to: string, ref: string, phase: string) {
      const matches = inbox(to).filter(e => e.id === ref), e = matches[0];
      requireProof(matches.length === 1 && signed(e, e.actor.instance, to) && Date.parse(e.createdAt) <= now &&
        now - Date.parse(e.createdAt) < 120000, "Missing, expired or invalid reply. Reconcile before continuing");
      const body = JSON.parse(e.body.text) as Record<string,string>;
      requireProof(body.phase === phase && uuid.test(body.id) && body.source === e.actor.instance && body.target === to, "Wrong switch participants");
      return body;
    }
    const prior = a.ready ? receive(actor, a.ready, "OFFER") : undefined;
    const source = party(prior?.source ?? a.agent), to = prior?.target ?? a.to, target = to ? party(to) : undefined;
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
    requireProof(elected.conductor === source.instance && elected.claimedBy === source.instance, "No incumbent proof");
    const control = () => rows.some(r => r.instance === actor && r.roles.length === 1 && r.roles[0] === "CONTROL" && r.scopes.includes(workspaceId)) ||
      store.listOrgMembership().some(g => g.instance === actor && g.role === "CONTROL" && g.scope === workspaceId);
    requireProof(!a.release && !a.claim && (actor === a.agent || (!a.handover && !prior && control())), "Unauthorized turn");
    const id = prior?.id ?? a.handover ?? randomUUID(), file = join(path, ".h2a", "handovers", id, "handover.md");
    const result = { id, phase: "PREPARE", holder: source.instance, source: source.instance, target: to ?? a.cli, run: null,
      evidence: [] as string[], next: a.agent + " accept or decline, pause and prepare " + file };
    async function send(to: string, data: object) {
      const args = { to, message: JSON.stringify(data), backend: "local" };
      const deliver = () => (d.send ?? handleSend)(store, signer, args);
      const sent = store.acquireMutationLocksForToolAsync ? await store.acquireMutationLocksForToolAsync("h2a_send", args, deliver,
        { signerInstance: actor, signal: d.signal }) : await deliver();
      requireProof("envelope" in sent && sent.envelope, "Delivery uncertain");
      result.evidence.push((sent.envelope as H2AEnvelope).id);
    }
    if (!a.handover && !prior) {
      if (actor !== a.agent) await send(a.agent, { ...a, id, phase: "REQUEST", workspaceId, localCloneKey, session: source.sessionId, initiator: self.sessionId });
      return result;
    }
    const standing = (d.active ?? activeConductorClaims)(root, workspaceId, [binding.legacyWorkspaceId]);
    requireProof(standing.length === 1 && standing[0].instance === source.instance, "Expected sole incumbent");
    const claim = standing[0].at, name = "switch-" + id;
    requireProof(Date.parse(claim) <= now, "Invalid claim timestamp");
    const registry = (d.registry ?? (await import("@sentropic/h2a-runtime")).readTempAuditRegistry)();
    requireProof(registry.state === "ok" && !registry.unreadable?.length, "Registry uncertain");
    const terminal = (s: H2ASession) => s.launchContext?.nativePty?.session ?? s.launchContext?.tmux?.session;
    const receivers = target && registry.entries.filter(r => !r.endedAt && r.tmuxSession && r.tmuxSession === terminal(target));
    const receiver = receivers?.[0], model = target?.host === "claude" ? receiver?.model ?? "unknown" : "muse-ember-1.1";
    requireProof(model && (!target || (receivers?.length === 1 && receiver && receiver.kind.startsWith("local-") && receiver.sessionClass === "human" &&
      receiver.cwd === path && receiver.tool === target.host && (target.host !== "muse" || (receiver.model === model && receiver.effort === "xhigh")))), "Verify attached model, effort and terminal");
    const facts = inspect(d.file ? d.file(file) : readPrivate(path, file, d.tracked), { format: "sentropic.conductor-handover/v1", handover_id: id,
      scope: workspaceId, source_instance: source.instance, source_claim_ref: claim, target_profile: target?.host ?? "muse", target_model: model }, now);
    requireProof(Date.parse(facts.cutoff) >= Date.parse(claim), "Cutoff predates the incumbent");
    result.evidence.push(facts.digest, claim);
    if (!target) {
      const owner = terminal(source);
      requireProof(owner, "Missing launch owner");
      const run = d.run ?? (await import("./mcp/server.js")).createMcpServer({ root, store, workspaceRoot: path, focusEnv: env,
        delegationContext: () => ({ origin: "mcp:h2a_run", delegatorInstance: actor, delegatorTmuxSession: owner }) }).callTool.bind(null, "h2a_run");
      const known = registry.entries.some(r => r.id === name) || (!d.file && existsSync(join(path, ".h2a", "runs", name)));
      let outcome = await run(known ? { name } : { name, workspace: path, profile: a.cli, model, effort: a.effort, gateway: "off",
        background: true, headless: false, h2aSidecar: true, prompt: `Read ${file}, verify SHA-256 ${facts.digest}. Report discrepancies to ${actor} and wait read-only.` }) as Record<string,unknown>;
      if (!known && outcome.state === "launching") outcome = await run({ name }) as typeof outcome;
      const fresh = (d.elect ?? conductorFor)({ root, workspaceId, gitCommonDir });
      requireProof(fresh.conductor === actor && fresh.claimedBy === actor, "Incumbent changed during launch. Freeze and reconcile");
      requireProof(outcome.state !== "launching" || outcome.launchId === name, "Unexpected launch name");
      if (outcome.state === "launching") return { ...result, phase: "LAUNCHING", run: outcome, next: actor + " inspect h2a_run by name on this server: " + name };
      const session = outcome.session as Record<string,unknown> | undefined;
      requireProof(!outcome.error && outcome.state === "started" && session?.id === name && session.profile === "muse" && session.workspace === path &&
        session.model === model && (!session.effectiveModel || session.effectiveModel === "unknown" || session.effectiveModel === model) &&
        session.mode === "interactive" && session.background === true, "Inspect launch by name on this server. Do not retry blindly");
      return { ...result, phase: "ATTACH_REQUIRED", run: outcome, next:
        `Verify pane, activity and actual model. Checkpoint and stop ${name}. After verified exit and complete conversation record use h2a resume ${name} --attach ` +
        `or reconstruct with h2a run muse ${path} --name switch-live-${id} --model ${model} --effort xhigh --h2a --no-gw` };
    }
    const record = { ...facts, id, model, receiverRun: receiver!.id, source: source.instance, target: target.instance, sourceSession: source.sessionId,
      targetSession: target.sessionId, workspaceId, localCloneKey, claim };
    const phase = prior ? "READY" : "OFFER", recipient = prior ? source.instance : target.instance;
    if (prior) {
      requireProof(env.H2A_SESSION_CLASS === "human" && Object.entries(record).every(([k,v]) => prior[k] === v), "Changed OFFER or unattached caller");
      const gate = (d.eligible ?? checkConductorClaim)(root, { instance: actor, workspacePath: path },
        { identity: { state: "identity_ready", instance: actor, sessionId: self.sessionId }, env });
      requireProof(!("error" in gate), "Claim eligibility refused");
      result.evidence.push(a.ready);
    }
    const message = { ...record, phase, previous: a.ready };
    const duplicate = inbox(recipient).find(e => {
      if (!e.body?.text || e.actor.instance !== actor) return false;
      let sent;
      try { sent = JSON.parse(e.body.text); } catch { return false; }
      if (sent?.id !== id || sent?.phase !== phase) return false;
      requireProof(signed(e, actor, recipient) && e.body.text === JSON.stringify(message) && now - Date.parse(e.createdAt) < 120000, "Reconcile and publish a linked revision");
      return true;
    });
    if (duplicate) result.evidence.push(duplicate.id); else await send(recipient, message);
    return { ...result, phase, run: facts.run, next: recipient + (prior ? " review reconstruction before release" : " verify file and lanes, report decisions, blockers, discrepancies and first safe action before READY") };
  } catch (e) {
    return { error: (e as Error).message, exit: (e as NodeJS.ErrnoException).code?.startsWith("E") ? 3 : 2 };
  }
}

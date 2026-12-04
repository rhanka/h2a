import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { ConductorTrustContext } from "@sentropic/h2a-runtime/conductor-trust";
import { canonicalize } from "../../canonical.js";
import type { LocalStore } from "../local-files/store.js";
import type { H2ASendSigner } from "../send.js";
import { digestBytes } from "../identity/possession.js";
import { appendSignedOperatorEvent, operatorKeyId, ownerOperatorKeyId, readSignedOperatorEvents,
  OPERATOR_GRANT_ISSUER, verifyOperatorPossession } from "../identity/operator-grant.js";

export const CONDUCTOR_CAPABILITIES = [
  "folder.trust", "hook.review", "hook.activate", "seat.read", "seat.request", "seat.release",
  "quota.reserve", "agent.launch", "audit.read", "publish.page", "publish.artifact",
  "publish.external", "budget.spend",
] as const;
export const SWARM_CAPABILITIES = ["seat.assign", "audit.workstation"] as const;
export type Capability = typeof CONDUCTOR_CAPABILITIES[number] | typeof SWARM_CAPABILITIES[number];
export const ALL_CAPABILITIES = [...CONDUCTOR_CAPABILITIES, ...SWARM_CAPABILITIES];
const policy = digestBytes("subcontractor-harness/v1:exact-workspaces:explicit-hook-activation:owner-capped-reserve");

interface Grant {
  kind: "GRANT";
  version: 1;
  id: string;
  target: string;
  capability: Capability;
  holder: { conductorName: string; scope: string; agentUuid: string; keyId: string; role: "CONDUCTOR" | "CONTROL" | "AGENTS" };
  issuer: { instance: typeof OPERATOR_GRANT_ISSUER; role: "PRINCIPAL"; keyId: string };
  rootMandate: "subcontractor-harness-owner-terminal";
  policy: string;
  exercise: true;
  issue: false;
  delegationDepth: 0;
  startsAt: string;
  expiresAt: string;
}

export interface Reserve {
  pools: Partial<Record<"codex" | "muse" | "agy" | "claude" | "vibe", number>>;
  caps: Record<string, number>;
}

type Event = Grant | { kind: "REVOKE"; version: 1; target: string; id: string; at: string } |
  { kind: "RESERVE"; version: 1; target: string; at: string; reserve: Reserve };

export function subcontractorPaths(store: LocalStore) {
  const root = realpathSync(store.paths.root);
  const dir = join(root, "subcontractors");
  return { root, dir, lock: join(dir, ".lock"), audit: join(dir, "audit.jsonl"), grants: join(dir, "grants.jsonl"),
    pin: join(root, "identity", "quarantine-grants", "owner.pub.pem") };
}

type Paths = ReturnType<typeof subcontractorPaths>;

export function readGrants(paths: Paths): Event[] {
  return readSignedOperatorEvents<Event>(paths.grants, paths.pin).map(event => {
    if (event.version !== 1 || event.target !== paths.root || !["GRANT", "REVOKE", "RESERVE"].includes(event.kind)) {
      throw new Error("operator grant has invalid scope or version");
    }
    return event;
  });
}

function roleFor(capability: Capability): Grant["holder"]["role"] {
  if (capability === "audit.workstation") return "CONTROL";
  if (capability === "seat.assign") return "AGENTS";
  return "CONDUCTOR";
}

export function writeHarnessGrant(store: LocalStore, paths: Paths, ownerKey: string, now: string, input:
  { capability: Capability; identity: ConductorTrustContext; expiresAt: string } |
  { revoke: string } | { reserve: Reserve }): Event {
  const events = readGrants(paths);
  const base = { version: 1 as const, target: paths.root };
  let event: Event;
  if ("revoke" in input) {
    if (!events.some(entry => entry.kind === "GRANT" && entry.id === input.revoke)) throw new Error("unknown grant ID");
    event = { ...base, kind: "REVOKE", id: input.revoke, at: now };
  } else if ("reserve" in input) {
    event = { ...base, kind: "RESERVE", reserve: input.reserve, at: now };
  } else {
    const { capability, identity } = input;
    const registration = store.findInstance(identity.instance);
    const active = store.listInstanceKeys(identity.instance);
    if (registration?.instance !== identity.instance || !registration.agentUuid || active.length !== 1 || !identity.conductorName) {
      throw new Error("grant requires a named fresh presence and exactly one registered identity key");
    }
    const expiresAt = new Date(input.expiresAt).toISOString();
    if (expiresAt <= now) throw new Error("grant expiry must be in the future");
    const issuerKey = ownerOperatorKeyId(ownerKey);
    const holderKey = operatorKeyId(active[0]!);
    if (issuerKey === holderKey) throw new Error("owner and holder must use distinct keys");
    const role = roleFor(capability);
    event = { ...base, kind: "GRANT", id: randomUUID(), capability, rootMandate: "subcontractor-harness-owner-terminal",
      policy, exercise: true, issue: false, delegationDepth: 0, startsAt: now, expiresAt,
      issuer: { instance: OPERATOR_GRANT_ISSUER, keyId: issuerKey, role: "PRINCIPAL" },
      holder: { conductorName: identity.conductorName, scope: role === "CONDUCTOR" ? identity.workspaceId : paths.root,
        agentUuid: registration.agentUuid, role, keyId: holderKey } };
  }
  appendSignedOperatorEvent(paths.grants, paths.pin, ownerKey, event);
  return event;
}

export function authorizeHarnessOperation(store: LocalStore, paths: Paths, events: readonly Event[], signer: H2ASendSigner,
  identity: ConductorTrustContext, capability: Capability, operation: { id: string; at: string; action: string; target: string; digest: string }) {
  const registration = store.findInstance(signer.instance);
  const role = roleFor(capability);
  const scope = role === "CONDUCTOR" ? identity.workspaceId : paths.root;
  const revoked = new Set(events.flatMap(event => event.kind === "REVOKE" ? [event.id] : []));
  const active = store.listInstanceKeys(signer.instance);
  if (!registration?.agentUuid || registration.instance !== signer.instance || identity.instance !== signer.instance) {
    throw new Error("a verified caller identity is required");
  }
  const grant = [...events].reverse().find((event): event is Grant => event.kind === "GRANT" &&
    !revoked.has(event.id) && event.capability === capability && event.policy === policy && event.exercise === true &&
    event.issue === false && event.delegationDepth === 0 && event.rootMandate === "subcontractor-harness-owner-terminal" &&
    event.issuer.instance === OPERATOR_GRANT_ISSUER && event.issuer.role === "PRINCIPAL" &&
    event.holder.conductorName === identity.conductorName && event.holder.scope === scope && event.holder.role === role &&
    event.holder.agentUuid === registration.agentUuid && event.startsAt <= operation.at && operation.at < event.expiresAt &&
    active.some(key => operatorKeyId(key) === event.holder.keyId));
  if (!grant) throw new Error(`an active owner-signed ${capability} grant is required`);
  const admission = { ...operation, actor: { ...grant.holder, instance: signer.instance },
    sessionId: identity.sessionId, grantId: grant.id, policy };
  const signature = verifyOperatorPossession(admission, signer, grant.holder.keyId, active);
  return { admission, signature };
}

export function operationDigest(value: unknown): string {
  return digestBytes(canonicalize(value));
}

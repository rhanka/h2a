import { randomUUID } from "node:crypto";

import {
  createEnvelope,
  signEnvelope,
  verifyEnvelopeSignature,
  type H2AEnvelope,
  type H2ARole,
  type H2ASession
} from "@sentropic/h2a";

import {
  assertHostQualifiedAddress,
  canonicalAddress,
  resolveRecipient,
  type RecipientResolution
} from "./local-files/paths.js";
import { hasLivePresenceOwner, listPresence } from "./local-files/presence.js";
import { listRecipientHints } from "./local-files/recipient-hints.js";
import type { LocalStore } from "./local-files/store.js";
import type { H2aClusterMeshMessaging } from "./cluster-mesh-messaging.js";

export const H2A_SEND_MAX_MESSAGE_BYTES = 64 * 1024;
export const H2A_SEND_TIMEOUT_MS = 10_000;

export class H2ASendError extends Error {
  readonly retryable = true;
  constructor(readonly code: "recipient_not_live" | "send_timeout", message: string) {
    super(message);
    this.name = "H2ASendError";
  }
}

export interface H2ASendSigner {
  readonly instance: string;
  readonly privateKeyPem: string;
}

export interface H2ASendMessageBody {
  readonly kind: "message";
  readonly topic: "MESSAGE";
  readonly text: string;
}

export interface SendLocalMessageInput {
  readonly store: LocalStore;
  readonly to: string;
  readonly message: string;
  readonly signer: H2ASendSigner;
  readonly now?: () => number;
  readonly randomId?: () => string;
  /** Live MCP discussion refuses dormant recipients before any side effect. */
  readonly requireLive?: boolean;
}

export interface SendLocalMessageResult {
  readonly ok: true;
  readonly from: string;
  readonly requestedRecipient: string;
  readonly recipient: string;
  readonly recipientLive: boolean;
  readonly freshSessions: number;
  readonly resolution: RecipientResolution["kind"] | "registered-name";
  readonly dormant: boolean;
  readonly reason?: string;
  readonly envelope: H2AEnvelope<H2ASendMessageBody>;
}

function requiredText(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`h2a send: ${label} must be a non-empty string`);
  }
  if (value.includes("\0")) {
    throw new Error(`h2a send: ${label} must not contain NUL bytes`);
  }
  return value;
}

function resolveRegisteredName(
  target: string,
  registrations: ReturnType<LocalStore["listInstances"]>
): { target: string; resolved: boolean } {
  if (target.includes(":") || target.includes("~")) return { target, resolved: false };
  const key = target.trim().toLocaleLowerCase();
  const matches = registrations.filter(
    (registration) => registration.name?.trim().toLocaleLowerCase() === key
  );
  if (matches.length > 1) {
    throw new Error(
      `'${target}' is ambiguous — ${matches.length} registered agents share it; ` +
        `address the exact instance (${matches.map((entry) => entry.instance).join(", ")}).`
    );
  }
  return matches.length === 1
    ? { target: matches[0].instance, resolved: true }
    : { target, resolved: false };
}

/** Shared by send and central's inbox-lock selection. */
export function resolveSendRecipient(
  requested: string,
  registrations: ReturnType<LocalStore["listInstances"]>,
  live: readonly H2ASession[],
  requireLive: boolean
) {
  const registeredInstances = registrations.map(entry => entry.instance);
  const name = requested.replace(/^h2a:/i, "").trim().toLowerCase();
  const registeredNames = new Map(registrations.map(entry => [canonicalAddress(entry.instance), entry.name]));
  const byInstance = new Map<string, { instance: string; name?: string }>();
  for (const session of live) {
    const key = canonicalAddress(session.instance);
    const matches = [session.name, registeredNames.get(key)].some(value => value?.trim().toLowerCase() === name);
    // Multiple attachments to the same inbox count as one candidate. Keep the
    // matching alias when one attachment knows the name and another doesn't.
    if (matches || !byInstance.has(key)) {
      byInstance.set(key, { instance: session.instance, ...(matches ? { name } : {}) });
    }
  }
  const liveInstances = [...byInstance.values()];
  const direct = resolveRecipient({ target: requested, registeredInstances, liveInstances });
  const hasLiveMatch = direct.kind === "deliver-resolved" || direct.kind === "deliver-hint" ||
    (direct.kind === "refuse" && direct.candidates !== undefined);
  const registeredName = requireLive || hasLiveMatch
    ? { target: requested, resolved: false }
    : resolveRegisteredName(requested, registrations);
  const target = { target: registeredName.target, registeredInstances };
  const resolution = registeredName.resolved ? resolveRecipient({ ...target, liveInstances }) : direct;
  let recipient = registeredName.target;
  if (resolution.kind === "deliver-resolved") recipient = resolution.recipient;
  if (resolution.kind === "deliver-hint") recipient = resolution.liveCandidate;
  return { target, registeredName, resolution, recipient };
}

/**
 * Prepare one authenticated message for either transport. The CLI and MCP
 * adapters share this primitive: resolution, signing and the
 * active-key check cannot drift between surfaces.
 */
function prepareMessage(input: SendLocalMessageInput): SendLocalMessageResult {
  const requestedRecipient = requiredText(input.to, "target").trim();
  const message = requiredText(input.message, "message");
  if (Buffer.byteLength(message, "utf8") > H2A_SEND_MAX_MESSAGE_BYTES) {
    throw new Error(`h2a send: message exceeds ${H2A_SEND_MAX_MESSAGE_BYTES} UTF-8 bytes`);
  }

  const registration = input.store.findInstance(input.signer.instance);
  if (!registration) {
    throw new Error(`h2a send: sender is not registered: ${input.signer.instance}`);
  }
  const registrations = input.store.listInstances();
  const fresh = listPresence(input.store.paths.root);
  // Resolve live owners first so dead attachments cannot make a live name ambiguous.
  const live = input.requireLive ? fresh.filter(hasLivePresenceOwner) : fresh;
  const { target, registeredName, resolution, recipient } = resolveSendRecipient(
    requestedRecipient, registrations, live, input.requireLive === true
  );
  if (input.requireLive &&
      (resolution.kind === "deliver" || resolution.kind === "deliver-dormant" ||
       (resolution.kind === "refuse" && resolution.candidates === undefined))) {
    // TTL and session deletion must not erase known addressing evidence.
    // Legacy publications/registrations also work before any hint was written.
    const known = resolveRecipient({ ...target, liveInstances: [
      ...registrations, ...listRecipientHints(input.store.paths.root),
      ...listPresence(input.store.paths.root, { includeExpired: true, sweep: false })
    ] });
    let unavailable: string | undefined;
    if (known.kind === "deliver-resolved" || known.kind === "deliver-hint") {
      unavailable = known.kind === "deliver-resolved" ? known.recipient : known.liveCandidate;
    } else if (known.kind === "refuse" && known.candidates !== undefined) {
      // Several sessions or evidence sources can describe the same instance.
      const candidates = [...new Map(known.candidates.map(instance => [canonicalAddress(instance), instance])).values()];
      if (candidates.length === 1) unavailable = candidates[0];
      else throw new Error(`'${requestedRecipient}' has no reachable live instance and is ambiguous — known recipients: ${candidates.join(", ")}; address the exact instance.`);
    }
    if (unavailable !== undefined) {
      // Do not promote historical names into admission even if the same instance
      // now has a living attachment under a different name.
      throw new H2ASendError("recipient_not_live", `h2a send: '${unavailable}' has no live presence for '${requestedRecipient}'`);
    }
  }
  if (resolution.kind === "refuse" || resolution.kind === "list") {
    throw new Error(resolution.reason);
  }

  assertHostQualifiedAddress(recipient, "recipient");

  const registeredRecipient = registrations.some(
    (entry) => canonicalAddress(entry.instance) === canonicalAddress(recipient)
  );
  const liveRecipient = live.filter(
    (session) => canonicalAddress(session.instance) === canonicalAddress(recipient)
  );
  if (input.requireLive && liveRecipient.length === 0) {
    throw new H2ASendError("recipient_not_live", `h2a send: '${recipient}' has no live presence`);
  }
  if (!registeredRecipient && liveRecipient.length === 0) {
    throw new Error(
      `h2a send: '${requestedRecipient}' matches no live or registered agent; resolve the peer first.`
    );
  }

  const role = (registration.roles[0] ?? "AGENTS") as H2ARole;
  const scope = registration.scopes[0] ?? "scope:default";
  const createdAt = new Date((input.now ?? Date.now)()).toISOString();
  const unsigned = createEnvelope<H2ASendMessageBody>({
    id: `env:send:${(input.randomId ?? randomUUID)()}`,
    type: "event",
    actor: { instance: input.signer.instance, role, scope },
    target: { instance: recipient },
    body: { kind: "message", topic: "MESSAGE", text: message },
    createdAt
  });
  const envelope = signEnvelope(unsigned, {
    by: input.signer.instance,
    privateKeyPem: input.signer.privateKeyPem
  });
  const keyIsActive = input.store
    .listInstanceKeys(input.signer.instance)
    .some((publicKeyPem) =>
      verifyEnvelopeSignature(envelope, publicKeyPem, { by: input.signer.instance })
    );
  if (!keyIsActive) {
    throw new Error(`h2a send: private key is not active for ${input.signer.instance}`);
  }

  const resolutionKind = registeredName.resolved ? "registered-name" : resolution.kind;
  const reason = registeredName.resolved
    ? `registered name resolved to ${recipient}.`
    : resolution.kind === "deliver-hint"
      ? `live alias resolved directly to ${recipient}.`
    : "reason" in resolution
      ? resolution.reason
      : undefined;
  return {
    ok: true,
    from: input.signer.instance,
    requestedRecipient,
    recipient,
    recipientLive: liveRecipient.length > 0,
    freshSessions: liveRecipient.length,
    resolution: resolutionKind,
    dormant: liveRecipient.length === 0,
    ...(reason ? { reason } : {}),
    envelope
  };
}

export function sendLocalMessage(input: SendLocalMessageInput): SendLocalMessageResult {
  const result = prepareMessage(input);
  input.store.putInboxMessage(result.recipient, result.envelope);
  return result;
}

export type H2AMessageBackend = "local" | "cluster-mesh";

export function messageBackend(value: unknown = "local"): H2AMessageBackend {
  if (value !== "local" && value !== "cluster-mesh") {
    throw new Error("h2a send: backend must be local or cluster-mesh");
  }
  return value;
}

/** Both adapters use the existing resolution/signing contract; only transport changes. */
export function sendMessage(input: SendLocalMessageInput & {
  readonly backend?: H2AMessageBackend;
  readonly clusterMesh?: H2aClusterMeshMessaging;
  /** Internal deadline override; never a tool argument. */
  readonly timeoutMs?: number;
}): SendLocalMessageResult | Promise<SendLocalMessageResult & {
  readonly backend: "cluster-mesh";
  readonly messageId: string;
}> {
  if (messageBackend(input.backend) === "local") return sendLocalMessage(input);
  const prepared = prepareMessage(input);
  const timeoutMs = input.timeoutMs ?? H2A_SEND_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError("h2a send: invalid timeout");
  let expired = false;
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new H2ASendError("send_timeout", `h2a send: backend did not acknowledge within ${timeoutMs}ms; delivery is unconfirmed`));
    }, timeoutMs);
  });
  const sending = (async () => {
    const { loadClusterMeshMessaging } = await import("./cluster-mesh-messaging.js");
    if (expired) throw new H2ASendError("send_timeout", "h2a send: deadline expired before backend initialization");
    const mesh = input.clusterMesh ?? await loadClusterMeshMessaging(input.store, input.signer);
    if (expired) throw new H2ASendError("send_timeout", "h2a send: deadline expired before dispatch");
    if (mesh.instance !== input.signer.instance) throw new Error("cluster-mesh: sender identity mismatch");
    const sent = await mesh.send(prepared.envelope);
    if (!sent.ok) throw new Error(`h2a send: cluster-mesh rejected message: ${sent.reason}`);
    return { ...prepared, backend: "cluster-mesh" as const, messageId: sent.messageId };
  })();
  return Promise.race([sending, timeout]).finally(() => clearTimeout(timer));
}

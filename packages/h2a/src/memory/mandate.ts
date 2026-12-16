/**
 * Authority to write to memory.
 *
 * The only accepted authority is an h2a MANDATE envelope that another actor
 * signed and addressed to this session's verified instance. h2a never issues,
 * completes or repairs one, and never reads one from tool arguments. C1 checks
 * the same bytes again against its own trust root.
 */
import { canonicalize, computeHash } from "../canonical.js";
import { canSignArtifactKind } from "../authority.js";
import { verifyEnvelopeSignature } from "../envelope.js";
import { effectiveOrgInstances } from "../org.js";
import type { LocalStore } from "../runtime/local-files/store.js";
import type { H2AEnvelope, H2AMandate } from "../types.js";
import { isRecord } from "./binding.js";

export const MANDATE_HEADER = "X-Sentropic-H2A-Mandate";
export const CAPTURE_RIGHT = "memory:capture";
/** Needed for an assigned context binding, on top of the right of the operation. */
export const CONTEXT_RIGHT = "memory:context:assemble";
/** The access boundary of the deployment may ask it for a withdrawal or a forget. */
export const LIFECYCLE_RIGHT = "memory:lifecycle";
const HEADER_MAX = 8_192;

export interface MemoryAuthority {
  /** Header value of a mandate granting these rights in this workspace, or undefined. */
  header(workspaceId: string, rights: readonly string[]): string | undefined;
}

type MandateStore = Pick<LocalStore, "readInbox" | "listInstanceKeys" | "findInstance" | "listOrgMembership">;
export type MandateEnvelope = H2AEnvelope<H2AMandate>;

/** base64url of the JCS bytes of the signed carrier, or undefined when C1 could not verify exactly these bytes. */
export function mandateHeader(envelope: MandateEnvelope): string | undefined {
  const { signatures: _signatures, ...view } = envelope;
  const text = canonicalize({ wireEnvelope: envelope, envelopeDigest: computeHash(view) });
  const header = Buffer.from(text, "utf8").toString("base64url");
  return text.normalize("NFC") === text && header.length <= HEADER_MAX ? header : undefined;
}

function isMandateFor(envelope: H2AEnvelope, instance: string): envelope is MandateEnvelope {
  const body: unknown = envelope.body;
  return envelope.artifactKind === "MANDATE" && isRecord(body) && body.kind === "MANDATE" && body.instance === instance &&
    typeof body.scope === "string" && Array.isArray(body.rights) &&
    (body.expiresAt === undefined || (typeof body.expiresAt === "string" && Date.parse(body.expiresAt) > Date.now()));
}

/** Signed by a registered issuer other than the holder, who holds an issuing role and whose key is still active. */
function isIssued(store: MandateStore, { actor, body, ...rest }: MandateEnvelope): boolean {
  if (actor.instance === body.instance || !canSignArtifactKind(actor.role, "MANDATE")) return false;
  const registration = store.findInstance(actor.instance);
  if (registration?.instance !== actor.instance) return false;
  const [issuer] = effectiveOrgInstances([registration], store.listOrgMembership().filter(grant => grant.instance === actor.instance));
  return issuer.roles.includes(actor.role) &&
    store.listInstanceKeys(actor.instance).some(key => verifyEnvelopeSignature({ actor, body, ...rest }, key, { by: actor.instance }));
}

/**
 * Every valid mandate of this instance, most recent first. `retained` holds those
 * this session already used, so that reading the message which brought one does
 * not end the authority; each is verified again like any other.
 */
export function sessionMandates(store: MandateStore, instance: string, retained: readonly MandateEnvelope[] = []): MandateEnvelope[] {
  return [...store.readInbox(instance), ...retained]
    .filter((envelope): envelope is MandateEnvelope => isMandateFor(envelope, instance) && isIssued(store, envelope))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function mandateAuthority(mandates: readonly MandateEnvelope[], used?: (mandate: MandateEnvelope) => void): MemoryAuthority {
  const grants = (workspaceId: string, rights: readonly string[]) => (mandate: MandateEnvelope): boolean =>
    mandate.body.scope === workspaceId && rights.every(right => mandate.body.rights.includes(right));
  return {
    header(workspaceId, rights) {
      for (const wanted of [[...rights, CONTEXT_RIGHT], rights]) {
        for (const mandate of mandates.filter(grants(workspaceId, wanted))) {
          const header = mandateHeader(mandate);
          if (header !== undefined) { used?.(mandate); return header; }
        }
      }
      return undefined;
    }
  };
}

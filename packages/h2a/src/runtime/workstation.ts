import { join } from "node:path";
import type { WorkstationCommand } from "@sentropic/h2a-runtime";
import { appendDurable } from "./identity/durable.js";
import { extractRawEd25519PublicKeyBase64 } from "./remote-agent/key-fingerprint.js";
import { generateNodeKey, loadNodeKey } from "./remote-agent/node-key.js";
import { requestAdmission } from "./workstation-admission.js";
import { enrollmentPath } from "./workstation-record.js";
import { defaultIsInteractive, writeDurablePrivateJson } from "./remote-agent/service.js";
import { signTrunkAuthPayload } from "./remote-agent/types.js";
import { WORKSTATION_VERB } from "./workstation-verb.js";

// The admission adapter gets a signer, never the key store or private material.
function workstationKey(configDir: string, create = true) {
  const key = (create ? generateNodeKey : loadNodeKey)({ configDir });
  if (key.state !== "present") return;
  return {
    nodeId: key.nodeId, fingerprint: key.fingerprint,
    publicKey: extractRawEd25519PublicKeyBase64(key.publicKeyPem),
    sign: (payload: Record<string, unknown>) => signTrunkAuthPayload(payload, key.privateKeyPem)
  };
}

type Refusal = "invalid site binding" | "invalid challenge" | "invalid approval URL" | "invalid poll"
  | "unknown" | "expired" | "denied" | "poll failed" | `${"open" | "poll"} refused (HTTP ${number})`;

export type Admission = (site: Parameters<WorkstationCommand["run"]>[0],
  key: NonNullable<ReturnType<typeof workstationKey>>) => Promise<Refusal | { enrollmentRef: string }>;

export function createWorkstationCommand(
  admit: Admission = requestAdmission, interactive = defaultIsInteractive
): WorkstationCommand {
  return {
    verb: WORKSTATION_VERB, interactive,
    async run(site) {
      const { configDir, server, userId } = site;
      const key = workstationKey(configDir);
      let outcome = key ? "failed" : "invalid workstation key";
      try {
        if (key) {
          const result = await admit(site, key);
          if (typeof result === "string") outcome = result;
          else {
            const current = workstationKey(configDir, false);
            if (current?.nodeId !== key.nodeId || current.fingerprint !== key.fingerprint) throw new Error("key changed");
            writeDurablePrivateJson(configDir, enrollmentPath(configDir), {
              version: 1, server, meshId: site.meshId, tenantId: site.tenantId, userId,
              nodeId: key.nodeId, fingerprint: key.fingerprint, enrollmentRef: result.enrollmentRef, acceptedServices: []
            });
            outcome = "enrolled";
          }
        }
      } catch {
        // A transport exception can quote a response body or a ceremony secret.
      } finally {
        const row = { at: new Date().toISOString(), userId, server, fingerprint: key?.fingerprint ?? null, outcome };
        appendDurable(join(configDir, "enrollment.jsonl"), JSON.stringify(row) + "\n", () => true);
      }
      if (outcome === "unknown") return `request unknown or expired, run h2a cluster ${WORKSTATION_VERB} again`;
      return outcome;
    }
  };
}

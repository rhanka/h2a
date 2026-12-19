import { join } from "node:path";
import type { WorkstationCommand } from "@sentropic/h2a-runtime";
import { appendDurable } from "./identity/durable.js";
import { extractRawEd25519PublicKeyBase64 } from "./remote-agent/key-fingerprint.js";
import { generateNodeKey } from "./remote-agent/node-key.js";
import { defaultIsInteractive } from "./remote-agent/service.js";
import { signTrunkAuthPayload } from "./remote-agent/types.js";
import { WORKSTATION_VERB } from "./workstation-verb.js";

// The admission adapter gets a signer, never the key store or private material.
function workstationKey(configDir: string) {
  const key = generateNodeKey({ configDir });
  if (key.state !== "present") return;
  return {
    nodeId: key.nodeId, fingerprint: key.fingerprint,
    publicKey: extractRawEd25519PublicKeyBase64(key.publicKeyPem),
    sign: (payload: Record<string, unknown>) => signTrunkAuthPayload(payload, key.privateKeyPem)
  };
}

export type Admission = (site: Parameters<WorkstationCommand["run"]>[0],
  key: NonNullable<ReturnType<typeof workstationKey>>) => Promise<string>;

export function createWorkstationCommand(
  admit: Admission = async () => "unavailable", interactive = defaultIsInteractive
): WorkstationCommand {
  return {
    verb: WORKSTATION_VERB, interactive,
    async run(site) {
      const { configDir, server, userId } = site;
      const key = workstationKey(configDir);
      let outcome = key ? "failed" : "invalid workstation key";
      try {
        if (key) outcome = await admit(site, key);
      } catch {
        // A transport exception can quote a response body or a ceremony secret.
      } finally {
        const row = { at: new Date().toISOString(), userId, server, fingerprint: key?.fingerprint ?? null, outcome };
        appendDurable(join(configDir, "enrollment.jsonl"), JSON.stringify(row) + "\n", () => true);
      }
      return outcome;
    }
  };
}

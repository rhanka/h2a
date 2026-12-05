/**
 * Resume primitives of record for the runtime launchers (`launch-identity.ts`
 * `registerResumeIdentityProvider`): the conversation binding as `bindings.ts`
 * reads it, pending winner included, and the proof of local key possession of
 * `possession.ts`, taken under the registry lock with the key events applied.
 */
import { join } from "node:path";
import { bindingKeyHash, pendingBindingWinner } from "./binding-commit.js";
import { findBinding } from "./bindings.js";
import { preparePossession } from "./possession.js";
import { isFallbackProviderSessionId } from "./resolver.js";

export const resumeIdentityProvider = {
  findBinding(
    storeRoot: string,
    host: string,
    hostSessionId: string,
  ): { readonly instance: string; readonly agentUuid: string } | undefined {
    if (isFallbackProviderSessionId(hostSessionId)) return undefined;
    // A pending winner outranks the journal, as in `reclaimOrMint`.
    const pending = pendingBindingWinner(join(storeRoot, "identity"), bindingKeyHash(host, hostSessionId));
    const binding = pending ?? findBinding(storeRoot, { host, providerSessionId: hostSessionId, workspaceId: "" });
    return binding && typeof binding.instance === "string" && typeof binding.agentUuid === "string"
      ? { instance: binding.instance, agentUuid: binding.agentUuid }
      : undefined;
  },
  provesLocalKey(storeRoot: string, instance: string): boolean {
    return preparePossession(storeRoot, instance) !== undefined;
  },
};

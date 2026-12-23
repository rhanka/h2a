import { readBridgeLock } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock";
import { RegistryError } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/descriptors";
import { MEMORY_PROVIDER_ID, type MemoryProviderRegistration } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/memory-provider";
import type { ComposeDaemonOptions } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/sentropic-daemon";
import { readCentralMemoryConfig } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-policy";

const MEMORY_HOST_CONTRACT = "sentropic.h2a-memory-host/v1";
const MEMORY_HOST_FACTORY = "createH2AMemoryHostAdapterV1";
const SETTINGS = new Set(["hostScope", "purposeRef", "timeoutMs", "hostBindingRef", "bridgeLockPath"]);
const BINDING_REF = /^[a-z0-9][a-z0-9._-]{0,127}$/;

interface MemoryHostAdapter extends MemoryProviderRegistration {
  contract: typeof MEMORY_HOST_CONTRACT;
  resolveSession: unknown;
  callTool: unknown;
  ingest: unknown;
}

/** Compose the selected registry from the deployment's in-process memory binding. */
export async function configuredMemoryRegistry(
  env: NodeJS.ProcessEnv
): Promise<Pick<ComposeDaemonOptions, "lock" | "memory"> | undefined> {
  const settings = readCentralMemoryConfig(env);
  if (settings === undefined) return undefined;
  if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
      !Object.keys(settings).every(key => SETTINGS.has(key))) {
    throw new RegistryError("invalid_parameters", `h2a.memory accepts only ${[...SETTINGS].join(", ")}`);
  }

  const { hostScope, purposeRef, timeoutMs, hostBindingRef, bridgeLockPath } =
    settings as Partial<Record<string, unknown>>;
  if (typeof hostBindingRef !== "string" || !BINDING_REF.test(hostBindingRef) ||
      (bridgeLockPath !== undefined && (typeof bridgeLockPath !== "string" || !bridgeLockPath.trim()))) {
    throw new RegistryError("invalid_parameters", "h2a.memory needs a valid hostBindingRef and, when set, a bridgeLockPath");
  }
  if (typeof hostScope !== "string" || !hostScope.trim() || typeof purposeRef !== "string" || !purposeRef.trim() ||
      (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0))) {
    throw new RegistryError("invalid_parameters", "h2a.memory needs hostScope, purposeRef and, when set, a positive integer timeoutMs");
  }

  const create = (await import("@sentropic/cluster-mesh") as Record<string, unknown>)[MEMORY_HOST_FACTORY];
  if (typeof create !== "function") {
    throw new RegistryError("missing_binding", `installed @sentropic/cluster-mesh does not export ${MEMORY_HOST_FACTORY}`);
  }
  const adapter = await create({ hostBindingRef }) as MemoryHostAdapter | undefined;
  if (adapter?.contract !== MEMORY_HOST_CONTRACT ||
      adapter.entry?.id !== MEMORY_PROVIDER_ID || adapter.builtin?.providerId !== MEMORY_PROVIDER_ID ||
      [adapter.resolveSession, adapter.callTool, adapter.ingest].some(method => typeof method !== "function")) {
    throw new RegistryError("invalid_entry", `the memory host adapter does not implement ${MEMORY_HOST_CONTRACT}`);
  }

  const memory = { entry: adapter.entry, builtin: adapter.builtin };
  const lock = bridgeLockPath === undefined ? undefined : readBridgeLock(bridgeLockPath, memory.entry);
  return { memory, lock };
}

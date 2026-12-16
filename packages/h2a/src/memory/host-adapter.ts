/**
 * Trusted composition of the memory provider in the central.
 *
 * The C1 host owns authentication, scope, enrollment and storage. h2a consumes
 * its typed adapter, adds the approved deployment policy, and names the
 * verified principal of each call. Nothing here comes from a session.
 */
import { readFileSync } from "node:fs";

import { readBridgeLock } from "../registry/bridge-lock.js";
import { RegistryError, type RegistryEntry } from "../registry/descriptors.js";
import { MEMORY_PROVIDER_ID, type MemoryProviderRegistration } from "../registry/memory-provider.js";
import type { ComposeDaemonOptions } from "../registry/sentropic-daemon.js";
import { centralConfigPath } from "../runtime/mcp-central-policy.js";
import { H2A_SESSION_META_KEY, isRecord, text, type SessionCallerRefV1 } from "./binding.js";
import type { MemoryCall, MemoryServiceBinder } from "./client.js";

export const MEMORY_HOST_CONTRACT = "sentropic.h2a-memory-host/v1";
/** Export C1 must publish from the installed cluster-mesh package. */
export const MEMORY_HOST_FACTORY = "createH2AMemoryHostAdapterV1";

/** One call, made for the verified h2a principal `principalRef`. */
export interface MemoryHostCallV1 extends MemoryCall {
  readonly principalRef: string;
}

/** The typed adapter of the C1 host, already bound to its own configuration and credentials. */
export interface MemoryHostAdapterV1 {
  readonly contract: typeof MEMORY_HOST_CONTRACT;
  readonly entry: RegistryEntry;
  readonly builtin: MemoryProviderRegistration["builtin"];
  /** `{ binding, enrollment: { workspace_id, enrolled } }` for exactly this carrier, or null when refused. */
  resolveSession(carrier: SessionCallerRefV1, call: MemoryHostCallV1): Promise<unknown>;
  /** One `engram_memory_*` call, answered with its published envelope. */
  callTool(name: string, args: Record<string, unknown>, call: MemoryHostCallV1): Promise<unknown>;
  ingest(input: Record<string, unknown>, call: MemoryHostCallV1): Promise<unknown>;
}

/** Approved deployment policy of this host, never taken from a caller. */
export interface MemoryHostPolicy {
  readonly hostScope: string;
  readonly purposeRef: string;
  readonly timeoutMs?: number;
}

type CentralMemoryRegistration = MemoryProviderRegistration & { service: MemoryServiceBinder };
export type LoadMemoryHostAdapter = (options: { hostBindingRef: string }) => Promise<MemoryHostAdapterV1>;

function acceptPolicy({ hostScope, purposeRef, timeoutMs }: Partial<Record<keyof MemoryHostPolicy, unknown>>): MemoryHostPolicy {
  if (!text(hostScope) || !text(purposeRef) || (timeoutMs !== undefined && !(Number.isSafeInteger(timeoutMs) && (timeoutMs as number) > 0))) {
    throw new RegistryError("invalid_parameters", "h2a.memory needs hostScope, purposeRef and, when set, a positive integer timeoutMs");
  }
  return Object.freeze({ hostScope: hostScope as string, purposeRef: purposeRef as string, ...(timeoutMs !== undefined ? { timeoutMs: timeoutMs as number } : {}) });
}

/** `{ entry, builtin, service }`, where `service` is scoped to one verified principal at each use. */
export function composeMemoryRegistration(adapter: MemoryHostAdapterV1, policy: MemoryHostPolicy): CentralMemoryRegistration {
  const approved = acceptPolicy(policy);
  if (adapter?.contract !== MEMORY_HOST_CONTRACT || adapter.entry?.id !== MEMORY_PROVIDER_ID || adapter.builtin?.providerId !== MEMORY_PROVIDER_ID ||
      [adapter.resolveSession, adapter.callTool, adapter.ingest].some(method => typeof method !== "function")) {
    throw new RegistryError("invalid_entry", `the memory host adapter does not implement ${MEMORY_HOST_CONTRACT}`);
  }
  return {
    entry: adapter.entry,
    builtin: adapter.builtin,
    service: principalRef => Object.freeze({
      ...approved,
      resolveSession: (call: MemoryCall) => adapter.resolveSession(call.meta[H2A_SESSION_META_KEY] as SessionCallerRefV1, { ...call, principalRef }),
      callTool: (name: string, args: Record<string, unknown>, call: MemoryCall) => adapter.callTool(name, args, { ...call, principalRef }),
      ingest: (input: Record<string, unknown>, call: MemoryCall) => adapter.ingest(input, { ...call, principalRef })
    })
  };
}

/** The adapter of the installed mesh. No installed version publishes it yet: that is stated, not replaced. */
const installedAdapter: LoadMemoryHostAdapter = async options => {
  const create = (await import("@sentropic/cluster-mesh") as Record<string, unknown>)[MEMORY_HOST_FACTORY];
  if (typeof create !== "function") {
    throw new RegistryError("missing_binding", `installed @sentropic/cluster-mesh does not export ${MEMORY_HOST_FACTORY}`);
  }
  return await create(options) as MemoryHostAdapterV1;
};

const SETTINGS = new Set(["hostScope", "purposeRef", "timeoutMs", "hostBindingRef", "bridgeLockPath"]);

/**
 * Registry composition from the operator's `h2a.memory` settings. Without
 * them nothing is loaded and memory stays unconfigured.
 */
export async function configuredMemoryRegistry(env: NodeJS.ProcessEnv, load: LoadMemoryHostAdapter = installedAdapter):
Promise<Pick<ComposeDaemonOptions, "lock" | "memory"> | undefined> {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(centralConfigPath(env), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new RegistryError("invalid_parameters", "the central configuration cannot be read");
  }
  const settings = isRecord(parsed) && isRecord(parsed.h2a) ? parsed.h2a.memory : undefined;
  if (settings === undefined) return undefined;
  if (!isRecord(settings) || !Object.keys(settings).every(key => SETTINGS.has(key)) || !text(settings.hostBindingRef) ||
      (settings.bridgeLockPath !== undefined && !text(settings.bridgeLockPath))) {
    throw new RegistryError("invalid_parameters", `h2a.memory accepts only ${[...SETTINGS].join(", ")}, and needs hostBindingRef`);
  }
  const policy = acceptPolicy(settings);
  const memory = composeMemoryRegistration(await load({ hostBindingRef: settings.hostBindingRef as string }), policy);
  return { ...(settings.bridgeLockPath !== undefined ? { lock: readBridgeLock(settings.bridgeLockPath as string, memory.entry) } : {}), memory };
}

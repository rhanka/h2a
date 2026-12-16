/**
 * Trusted composition of the memory provider in the central.
 *
 * The C1 host owns authentication, scope, enrollment and storage. h2a consumes
 * its typed adapter, adds the approved deployment policy, and names the
 * verified principal of each call. Nothing here comes from a session.
 */
import { readFileSync } from "node:fs";

import { readBridgeLock, rotateLockCommand, type BridgeLock } from "../registry/bridge-lock.js";
import { RegistryError, type RegistryEntry } from "../registry/descriptors.js";
import { MEMORY_PROVIDER_ID, type MemoryProviderRegistration } from "../registry/memory-provider.js";
import type { ComposeDaemonOptions } from "../registry/sentropic-daemon.js";
import { centralConfigPath } from "../runtime/mcp-central-policy.js";
import { H2A_SESSION_META_KEY, isRecord, text, type SessionCallerRefV1 } from "./binding.js";
import type { MemoryCall, MemoryServiceBinder } from "./client.js";
import { codeOf, MemoryUnavailableError } from "./mode.js";

export const MEMORY_HOST_CONTRACT = "sentropic.h2a-memory-host/v1";
/** Published by @sentropic/cluster-mesh from 0.30.25 on. */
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

/** A host that could not be composed: every use is refused with the code of its first failure. */
export function refusedMemoryService(error: unknown): MemoryServiceBinder {
  const code = codeOf(error);
  return () => { throw new MemoryUnavailableError("memory-service-not-bound", code); };
}

const written = (value: unknown): value is string => text(value) && (value as string).trim() !== "";
/** The reference form the host accepts. */
const BINDING_REF = /^[a-z0-9][a-z0-9._-]{0,127}$/;

function acceptPolicy({ hostScope, purposeRef, timeoutMs }: Partial<Record<keyof MemoryHostPolicy, unknown>>): MemoryHostPolicy {
  if (!written(hostScope) || !written(purposeRef) || (timeoutMs !== undefined && !(Number.isSafeInteger(timeoutMs) && (timeoutMs as number) > 0))) {
    throw new RegistryError("invalid_parameters", "h2a.memory needs hostScope, purposeRef and, when set, a positive integer timeoutMs");
  }
  return Object.freeze({ hostScope, purposeRef, ...(timeoutMs !== undefined ? { timeoutMs: timeoutMs as number } : {}) });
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

/**
 * The adapter of the installed mesh, for the host the deployment bound under
 * this reference. An older mesh, or a host nobody bound, is stated and never replaced.
 */
const installedAdapter: LoadMemoryHostAdapter = async options => {
  const create = (await import("@sentropic/cluster-mesh") as Record<string, unknown>)[MEMORY_HOST_FACTORY];
  if (typeof create !== "function") {
    throw new RegistryError("missing_binding", `installed @sentropic/cluster-mesh does not export ${MEMORY_HOST_FACTORY}`);
  }
  return await create(options) as MemoryHostAdapterV1;
};

/** The operator's lock. Each mesh release changes the pinned entry: the refusal names the command that renews it. */
function selectedLock(path: string, entry: RegistryEntry): BridgeLock {
  try { return readBridgeLock(path, entry); }
  catch (error) {
    if ((error as { code?: unknown }).code !== "integrity_mismatch") throw error;
    const { host, profile } = JSON.parse(readFileSync(path, "utf8")) as BridgeLock;
    throw new RegistryError("integrity_mismatch", `${(error as Error).message.replace(/^integrity_mismatch: /, "")}; run ${rotateLockCommand(path, host, profile)}`);
  }
}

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
  if (!isRecord(settings) || !Object.keys(settings).every(key => SETTINGS.has(key)) ||
      !(text(settings.hostBindingRef) && BINDING_REF.test(settings.hostBindingRef as string)) ||
      (settings.bridgeLockPath !== undefined && !text(settings.bridgeLockPath))) {
    throw new RegistryError("invalid_parameters", `h2a.memory accepts only ${[...SETTINGS].join(", ")}, and needs a hostBindingRef of lower-case letters, digits, ".", "_" or "-"`);
  }
  const policy = acceptPolicy(settings);
  const memory = composeMemoryRegistration(await load({ hostBindingRef: settings.hostBindingRef as string }), policy);
  return { ...(settings.bridgeLockPath !== undefined ? { lock: selectedLock(settings.bridgeLockPath as string, memory.entry) } : {}), memory };
}

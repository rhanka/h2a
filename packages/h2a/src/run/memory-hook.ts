/**
 * Launch and resume hook of the optional memory mode.
 *
 * Loaded only for `memory=engram`. It never throws and never sees the native
 * arguments: unavailable memory is reported and the launch goes on unchanged,
 * with no other provider tried.
 */
import { isAbsolute } from "node:path";

import { deriveWorktreeId, isRecord, isSessionPseudonym, text } from "../memory/binding.js";
import { openMemoryClient, type MemoryServiceBinder } from "../memory/client.js";
import { MemoryUnavailableError, type MemoryReport } from "../memory/mode.js";
import { recallForBrief } from "../memory/recall.js";
import { openMemorySession, planMemorySession } from "../memory/sessions.js";
import { H2A_RUN_PROFILES, type H2aRunExecutor, type H2aRunRequest } from "../runtime/mcp/agent-launch.js";

export interface MemoryHookInput {
  readonly phase: "launch" | "resume";
  readonly workspace: string;
  /** Profile of the launched CLI: a native conversation id belongs to it. */
  readonly host: string;
  /** Absent on a native resume without a brief: the session is bound, nothing is recalled. */
  readonly prompt?: string;
  readonly conversationId?: string;
  /** Pseudonym the run registry recorded for the launch being resumed. */
  readonly launchedAs?: string;
}

const HOSTS: readonly string[] = H2A_RUN_PROFILES;
const FIELDS = new Set(["phase", "workspace", "host", "prompt", "conversationId", "launchedAs"]);

/** The closed launch description a CLI sends to the central, or undefined. */
export function parseMemoryHookInput(value: unknown): MemoryHookInput | undefined {
  if (!isRecord(value) || !Object.keys(value).every(key => FIELDS.has(key))) return undefined;
  const { phase, workspace, host, prompt, conversationId, launchedAs } = value;
  if ((phase !== "launch" && phase !== "resume") || typeof workspace !== "string" || !isAbsolute(workspace) || workspace.includes("\0") ||
      typeof host !== "string" || !HOSTS.includes(host) || (prompt !== undefined && typeof prompt !== "string") ||
      (conversationId !== undefined && !text(conversationId)) || (launchedAs !== undefined && !isSessionPseudonym(launchedAs))) return undefined;
  return value as unknown as MemoryHookInput;
}

export interface MemoryHookResult {
  /** The brief to deliver, unchanged unless something was recalled. */
  readonly prompt?: string;
  readonly report: MemoryReport;
}

/** Trusted side of a launch: the bound transport, and the verified principal asking. */
export interface MemoryLaunchHost {
  /** h2a root that keeps the associations. */
  readonly root: string;
  /** Absent while the asking attachment has no verified identity. */
  readonly principalRef?: string;
  readonly service: MemoryServiceBinder;
}

export async function runMemoryHook(input: MemoryHookInput, host?: MemoryLaunchHost): Promise<MemoryHookResult> {
  const brief = input.prompt === undefined ? {} : { prompt: input.prompt };
  try {
    if (!host) throw new MemoryUnavailableError("memory-service-not-bound");
    const { principalRef } = host;
    if (principalRef === undefined) throw new MemoryUnavailableError("memory-binding-unavailable", "identity_unverified");
    const { hostScope } = host.service(principalRef);
    const planned = planMemorySession(host.root, {
      host: input.host, principalRef, derivedWorktreeId: deriveWorktreeId(hostScope, input.workspace),
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      ...(input.launchedAs !== undefined ? { launchedAs: input.launchedAs } : {})
    });
    const client = await openMemoryClient(host.service(planned.principalRef), planned);
    const { sessionPseudoId, derivedWorktreeId } = openMemorySession(host.root, planned);
    const ready = { requested: "engram", effective: "engram", session: { sessionPseudoId, derivedWorktreeId } } as const;
    if (input.prompt === undefined || input.prompt.trim() === "") return { ...brief, report: ready };
    const { block, summary } = await recallForBrief(client, input.prompt);
    return { prompt: input.prompt + block, report: { ...ready, recall: summary } };
  } catch (error) {
    const { reason, code } = error instanceof MemoryUnavailableError ? error : new MemoryUnavailableError("memory-service-unavailable");
    return { ...brief, report: { requested: "engram", effective: "unavailable", reason, ...(code ? { code } : {}) } };
  }
}

/** Run one launch with its recall; the launcher receives a plain request and the association to pass on. */
export async function launchWithMemory(request: H2aRunRequest, execute: H2aRunExecutor, host?: MemoryLaunchHost): Promise<unknown> {
  const { memory: _mode, ...plain } = request;
  const { prompt, report } = await runMemoryHook({ phase: "launch", workspace: request.workspace, host: request.profile, prompt: request.prompt }, host);
  const result = await execute({ ...plain, prompt: prompt ?? request.prompt,
    ...(report.effective === "engram" ? { memorySession: report.session.sessionPseudoId } : {}) });
  return result && typeof result === "object" ? { ...result, memory: report } : result;
}

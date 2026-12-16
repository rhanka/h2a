/**
 * Launch and resume hook of the optional memory mode.
 *
 * Loaded only for `memory=engram`. It never throws and never sees the native
 * arguments: unavailable memory is reported and the launch goes on unchanged,
 * with no other provider tried.
 */
import { deriveSessionCaller } from "../memory/binding.js";
import { openMemoryClient, type MemoryServicePort } from "../memory/client.js";
import { MemoryUnavailableError, type MemoryReport } from "../memory/mode.js";
import { recallForBrief } from "../memory/recall.js";
import type { H2aRunExecutor, H2aRunRequest } from "../runtime/mcp/agent-launch.js";

export interface MemoryHookInput {
  readonly phase: "launch" | "resume";
  readonly workspace: string;
  /** Absent on a native resume without a brief: the session is bound, nothing is recalled. */
  readonly prompt?: string;
  readonly conversationId?: string;
}

export interface MemoryHookResult {
  /** The brief to deliver, unchanged unless something was recalled. */
  readonly prompt?: string;
  readonly report: MemoryReport;
}

export async function runMemoryHook(input: MemoryHookInput, service?: MemoryServicePort): Promise<MemoryHookResult> {
  const brief = input.prompt === undefined ? {} : { prompt: input.prompt };
  try {
    if (!service) throw new MemoryUnavailableError("memory-service-not-bound");
    const session = deriveSessionCaller({
      hostScope: service.hostScope, workspace: input.workspace,
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {})
    });
    const client = await openMemoryClient(service, session);
    const ready = { requested: "engram", effective: "engram", session } as const;
    if (input.prompt === undefined || input.prompt.trim() === "") return { ...brief, report: ready };
    const { block, summary } = await recallForBrief(client, input.prompt);
    return { prompt: input.prompt + block, report: { ...ready, recall: summary } };
  } catch (error) {
    const { reason, code } = error instanceof MemoryUnavailableError ? error : new MemoryUnavailableError("memory-service-unavailable");
    return { ...brief, report: { requested: "engram", effective: "unavailable", reason, ...(code ? { code } : {}) } };
  }
}

/** Run one launch with its recall; the launcher itself only receives a plain request. */
export async function launchWithMemory(request: H2aRunRequest, execute: H2aRunExecutor, service?: MemoryServicePort): Promise<unknown> {
  const { memory: _mode, ...plain } = request;
  const { prompt, report } = await runMemoryHook({ phase: "launch", workspace: request.workspace, prompt: request.prompt }, service);
  const result = await execute({ ...plain, prompt: prompt ?? request.prompt });
  return result && typeof result === "object" ? { ...result, memory: report } : result;
}

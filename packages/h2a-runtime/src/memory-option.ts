/**
 * `--memory` on `run` and `resume`.
 *
 * Memory policy lives in the core, which injects the hook. This side only
 * parses the option, delivers the returned brief and reports the outcome.
 */
export type MemoryHookInput = {
  phase: "launch" | "resume";
  workspace: string;
  prompt?: string;
  conversationId?: string;
};

export type MemoryReport = {
  readonly requested: "engram";
  readonly effective: "engram" | "unavailable";
  readonly reason?: string;
  readonly recall?: { readonly results: number; readonly details: number; readonly omitted: number; readonly bytes: number };
};

export type MemoryHook = (input: MemoryHookInput) => Promise<{ prompt?: string; report: MemoryReport }>;

export const MEMORY_OPTION_HELP =
  "startup memory: off (default) or engram (recall admitted decisions into the launch prompt; the launch continues when memory is unavailable)";

/** True for engram, false for off; any other value is refused before a launch. */
export function memoryRequested(value: string | undefined): boolean {
  if (value === undefined || value === "off") return false;
  if (value === "engram") return true;
  throw new Error("--memory must be off|engram");
}

/** A native resume: the conversation id names the session when it is known. */
export const resumeMemoryInput = (workspace: string, conversationId: string | undefined): MemoryHookInput =>
  ({ phase: "resume", workspace, ...(conversationId ? { conversationId } : {}) });

const unavailable = (reason: string): MemoryReport => ({ requested: "engram", effective: "unavailable", reason });

/** Never fails a launch: the brief comes back unchanged when memory is unavailable. */
export async function applyMemory(hook: MemoryHook | undefined, input: MemoryHookInput): Promise<{ prompt?: string; report: MemoryReport }> {
  let outcome: { prompt?: string; report: MemoryReport };
  try {
    outcome = hook ? await hook(input) : { report: unavailable("memory-service-not-bound") };
  } catch {
    outcome = { report: unavailable("memory-service-unavailable") };
  }
  const { report } = outcome;
  const recall = report.recall
    ? `${report.recall.details} of ${report.recall.results} results recalled with their text (${report.recall.bytes} bytes)`
    : "session bound, nothing recalled (no launch prompt)";
  process.stderr.write(report.effective === "engram"
    ? `[h2a] memory engram: ${recall}\n`
    : `[h2a] memory engram unavailable: ${report.reason ?? "memory-service-unavailable"}\n`);
  const prompt = outcome.prompt ?? input.prompt;
  return { report, ...(prompt !== undefined ? { prompt } : {}) };
}

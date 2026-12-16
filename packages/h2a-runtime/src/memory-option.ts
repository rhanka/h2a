/**
 * `--memory` on `run` and `resume`.
 *
 * Memory policy lives in the core, which injects the hook. This side only
 * parses the option, delivers the returned brief and reports the outcome.
 */
export type MemoryHookInput = {
  phase: "launch" | "resume";
  workspace: string;
  /** Profile of the launched CLI: a native conversation id belongs to it. */
  host: string;
  prompt?: string;
  conversationId?: string;
  /** Pseudonym recorded on the run row being resumed. */
  launchedAs?: string;
};

export type MemoryReport = {
  readonly requested: "engram";
  readonly effective: "engram" | "unavailable";
  readonly reason?: string;
  readonly session?: { readonly sessionPseudoId: string; readonly derivedWorktreeId: string };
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

/** A native resume: its conversation names the session, or the launch recorded on its row when it had none yet. */
export const resumeMemoryInput = (host: string, workspace: string, row: { convId?: string; memorySession?: string }): MemoryHookInput =>
  ({ phase: "resume", host, workspace, ...(row.convId ? { conversationId: row.convId } : {}), ...(row.memorySession ? { launchedAs: row.memorySession } : {}) });

/**
 * Marker inherited by the launched session: `<terminal>:<pseudonym>`. It names
 * its terminal, so a session launched from inside another one cannot use it.
 */
const MEMORY_SESSION_ENV = "H2A_MEMORY_SESSION";

/** The pseudonym granted to this terminal, if any. */
export function memorySessionOf(terminal: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const marker = env[MEMORY_SESSION_ENV] ?? "";
  const pseudonym = marker.startsWith(`${terminal}:`) ? marker.slice(terminal.length + 1) : "";
  return /^session:[0-9a-f]{64}$/.test(pseudonym) ? pseudonym : undefined;
}

const unavailable = (reason: string): MemoryReport => ({ requested: "engram", effective: "unavailable", reason });

/**
 * Never fails a launch: the brief comes back unchanged when memory is
 * unavailable. `terminal` receives the association; without one, startup
 * recall is all this launch gets.
 */
export async function applyMemory(hook: MemoryHook | undefined, input: MemoryHookInput, terminal?: string): Promise<{ prompt?: string; report: MemoryReport }> {
  let outcome: { prompt?: string; report: MemoryReport };
  try {
    outcome = hook ? await hook(input) : { report: unavailable("memory-service-not-bound") };
  } catch {
    outcome = { report: unavailable("memory-service-unavailable") };
  }
  const { report } = outcome;
  if (terminal && report.session) process.env[MEMORY_SESSION_ENV] = `${terminal}:${report.session.sessionPseudoId}`;
  else delete process.env[MEMORY_SESSION_ENV];
  const recall = report.recall
    ? `${report.recall.details} of ${report.recall.results} results recalled with their text (${report.recall.bytes} bytes)`
    : "session bound, nothing recalled (no launch prompt)";
  process.stderr.write(report.effective === "engram"
    ? `[h2a] memory engram: ${recall}\n`
    : `[h2a] memory engram unavailable: ${report.reason ?? "memory-service-unavailable"}\n`);
  const prompt = outcome.prompt ?? input.prompt;
  return { report, ...(prompt !== undefined ? { prompt } : {}) };
}

/**
 * Does a RUNNING native pty session actually have an agent in it?
 *
 * A native pty host outlives its agent: when the CLI exits, the launch
 * wrapper drops to a login shell (`LOCAL_WRAPPER`) inside the SAME pty, so the
 * host keeps reporting the session `status: "running"` and `kill(pid, 0)`
 * keeps succeeding on its leader — both are true of an EMPTY shell. `h2a
 * resume` adopted such a session and printed its attach hint without ever
 * starting the CLI: `h2a resume kvm` said « [h2a] attach: h2a attach kvm »
 * and nothing ran.
 *
 * The host already publishes the discriminant: `applicationFacet` (see the
 * application facet contract in `native-terminal/protocol.ts`) is `"cli"` only
 * while a process stamped as the session's AGENT owns the pty's foreground,
 * and `"shell"` / `"other"` / `"unknown"` otherwise. So:
 *
 *  - `"cli"` → an agent runs: adoption is correct.
 *  - anything else → the pty is NOT running an agent: resume must refuse
 *    rather than adopt, and `--replace` is the way to relaunch into it.
 *
 * A host too old to report the facet at all yields `UNKNOWN_APPLICATION_
 * FOREGROUND` through the same (already additive) field, which lands in the
 * same non-`"cli"` branch: an unprovable agent is never adopted.
 */
import type { ApplicationForeground } from "./native-terminal/protocol.js";

export type NativeAgentPresence =
  | Readonly<{ state: "agent" }>
  | Readonly<{ state: "empty"; facet: "shell" | "other" | "unknown" }>;

/**
 * Classify a session's published foreground. `undefined` is a session that
 * reported no facet at all (an older adopting caller or a host that predates
 * the field): treated as empty, never as an agent.
 */
export function nativeAgentPresence(
  foreground: Partial<ApplicationForeground> | undefined,
): NativeAgentPresence {
  const facet = foreground?.applicationFacet;
  if (facet === "cli") return { state: "agent" };
  return { state: "empty", facet: facet ?? "unknown" };
}

/** Typed refusal for a resume that would otherwise adopt an empty pty. */
export class NativeSessionEmptyPtyError extends Error {
  readonly code = "CE_SESSION_EMPTY_PTY";
  constructor(
    readonly id: string,
    readonly facet: "shell" | "other" | "unknown",
  ) {
    const what = facet === "shell"
      ? "the pty is a bare login shell (the agent exited, the pty host stayed up)"
      : facet === "other"
        ? "the pty foreground is neither the agent nor its shell"
        : "the pty host does not report which process owns its foreground";
    super(
      `native session ${id} is running but has no agent: ${what}. ` +
        `Nothing was started. Relaunch the agent into it with --replace, ` +
        `or stop it first: h2a stop ${id} --reason restart`,
    );
    this.name = "NativeSessionEmptyPtyError";
  }

  /** One-line operator message (no stack): what was refused and how to proceed. */
  toMessage(): string {
    return `[h2a] ${this.code}: ${this.message}`;
  }
}

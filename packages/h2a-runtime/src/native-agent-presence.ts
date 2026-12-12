/**
 * Does a RUNNING native pty session actually have an agent in it?
 *
 * A native pty host outlives its agent: when the CLI exits, the launch
 * wrapper drops to a login shell (`LOCAL_WRAPPER`) inside the SAME pty, so the
 * host keeps reporting the session `status: "running"` and `kill(pid, 0)`
 * keeps succeeding on its leader — both are true of an EMPTY shell. `h2a
 * resume` adopted such a session and printed its attach hint without ever
 * starting the CLI: `h2a resume agent-a` said « [h2a] attach: h2a attach agent-a »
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
import { applicationForeground, type ApplicationForeground } from "./native-terminal/protocol.js";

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

/** The slice of a native create/launch reply the agent-pid rule needs. */
export type NativeLaunchForeground = Readonly<{
  pid?: number | undefined;
  foregroundProcessGroup?: number | null;
  applicationFacet?: ApplicationForeground["applicationFacet"];
  applicationIncarnation?: string | null;
  foregroundRevision?: number;
}>;

/**
 * The pid a registry row may record as the AGENT of a freshly created native
 * session, or `undefined` when the launch cannot prove one.
 *
 * The pid a native launch reports is the pty LEADER, and the leader is the
 * `LOCAL_WRAPPER` bash: it starts the agent as a child and then `exec /bin/bash
 * -l` in the SAME pid with the SAME start-time. A recorded leader pid is
 * therefore indistinguishable from the empty login shell the wrapper becomes
 * when the agent exits — persisting it makes every pid-based guard read an empty
 * pty as a live agent (the B3 false positive this PR exists to remove).
 *
 * The host does publish the reliable answer at creation: the TERMINAL's
 * foreground process group, which is the trusted agent's own group while the
 * facet is `cli`. That group is the agent pid unless it IS the leader (the
 * guardian or wrapper exec'd into the agent, so the leader is trustworthy as
 * itself); anything else — a shell facet, no facet, no group — proves nothing
 * and the row carries no agent pid, which every consumer already treats as
 * "fall back to the host probe" rather than "no writer".
 */
export function nativeAgentPid(state: NativeLaunchForeground | undefined): number | undefined {
  if (!state) return undefined;
  const foreground = applicationForeground(state);
  if (foreground.applicationFacet !== "cli") return undefined;
  const group = foreground.foregroundProcessGroup;
  if (group === null || !Number.isSafeInteger(group) || group <= 0) return undefined;
  if (state.pid !== undefined && group === state.pid) return undefined;
  return group;
}

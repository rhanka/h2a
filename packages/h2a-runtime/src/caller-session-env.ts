/**
 * Caller-session markers scrubbed from every CLI an h2a launcher starts.
 *
 * `h2a run` (and the restore / delegate / sidecar launchers) is often called
 * from INSIDE another agent session: a Claude Code Bash tool, an MCP server of
 * a plugin, a Codex shell, an h2a-managed PTY. Those hosts export markers that
 * describe THEIR session (its conversation id, its messaging socket, its
 * transcript policy, its h2a PTY). Inherited by a new CLI, they make it believe
 * it is the caller's child: Claude Code starts with "Transcript saving is off —
 * inherited CLAUDE_CODE_CHILD_SESSION marker", writes no `~/.claude/sessions`
 * entry, and never gets a conversation id; the h2a MCP identity resolver reads
 * the caller's `CLAUDE_CODE_SESSION_ID`.
 *
 * The scrub list is EXPLICIT (exact names, plus the few documented name
 * prefixes below). It never touches configuration: API keys and auth tokens
 * (`ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_CODE_OAUTH_TOKEN`, ...), provider
 * switches (`CLAUDE_CODE_USE_BEDROCK`, ...), `PATH`, `HOME`, locale (`LANG`,
 * `LC_*`), proxies (`HTTP(S)_PROXY`, `NO_PROXY`), `CODEX_HOME`, h2a
 * configuration (`H2A_SESSION_HOST`, `H2A_SESSION_EXPIRY_MS`, `H2A_ROOT`,
 * `H2A_NATIVE_SOCKET`, ...) and the delegation chain markers the delegate
 * launcher sets on purpose (`REMOTE_JOB_ID`, `REMOTE_DELEGATE_DEPTH`). Gateway
 * routing keeps its own dedicated scrub (`DIRECT_ROUTING_SCRUB_PRELUDE`).
 *
 * h2a markers the launcher owns (`H2A_SESSION_CLASS`, `H2A_NATIVE_TERMINAL`,
 * `H2A_NATIVE_PTY_SESSION`, `H2A_SESSION_TOKEN`, `H2A_SESSION_REF`,
 * `H2A_SESSION_PROOF_PATH`) are scrubbed from the record
 * and then stamped again by the launcher for the NEW session only.
 */

/** One family of markers exported by a caller host into its child processes. */
export type CallerSessionMarkerFamily = Readonly<{
  /** Exact variable names. */
  exact: readonly string[];
  /** Name prefixes (whole family exported under one namespace). */
  prefixes: readonly string[];
}>;

export const CALLER_SESSION_MARKER_FAMILIES = {
  /** Claude Code session context exported to Bash tools, hooks and plugin MCP servers. */
  "claude-code": {
    exact: [
      "CLAUDECODE",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_CODE_SESSION_ID",
      "CLAUDE_CODE_CHILD_SESSION",
      "CLAUDE_CODE_CHILD_NOTES_DIR",
      "CLAUDE_CODE_BRIDGE_SESSION_ID",
      "CLAUDE_CODE_SESSION_ATTENDED",
      "CLAUDE_CODE_SUPPRESS_SESSION_ATTRIBUTION",
      "CLAUDE_CODE_EXECPATH",
      "CLAUDE_CODE_SSE_PORT",
      "CLAUDE_PID",
      "CLAUDE_PLUGIN_ROOT",
      "CLAUDE_PLUGIN_DATA",
    ],
    prefixes: ["CLAUDE_CODE_MESSAGING_"],
  },
  /** Codex sandbox / thread context exported to its shell tool. */
  codex: {
    exact: [
      "CODEX_THREAD_ID",
      "CODEX_SANDBOX",
      "CODEX_SANDBOX_NETWORK_DISABLED",
      "CODEX_COMPANION_SESSION_ID",
    ],
    prefixes: [],
  },
  /** Gemini CLI shell-tool marker. */
  gemini: { exact: ["GEMINI_CLI"], prefixes: [] },
  /** Generic "running under an AI agent" marker. */
  agent: { exact: ["AI_AGENT"], prefixes: [] },
  /** h2a session identity of the caller (the launcher re-stamps its own). */
  "h2a-session": {
    exact: [
      "H2A_SESSION_CLASS",
      "H2A_SESSION_TOKEN",
      "H2A_SESSION_REF",
      "H2A_SESSION_PROOF_PATH",
      "H2A_NATIVE_TERMINAL",
      "H2A_NATIVE_PTY_SESSION",
      "H2A_NATIVE_TARGET_SESSION",
      "H2A_NATIVE_PRESENCE_NAME",
      "H2A_NATIVE_PRESENCE_BINDING",
      "H2A_NATIVE_PRESENCE_PID",
      "H2A_NATIVE_FOREGROUND_ROLE",
      "H2A_MCP_READY_FILE",
      "H2A_MCP_READY_NONCE",
      "H2A_ATTACH_RESET_RECEIPT",
      "H2A_CLIENT_RECOVERY_GUARD_ACTIVE",
    ],
    prefixes: [],
  },
} as const satisfies Record<string, CallerSessionMarkerFamily>;

export type CallerSessionMarkerFamilyName = keyof typeof CALLER_SESSION_MARKER_FAMILIES;

const ALL_FAMILIES = Object.keys(CALLER_SESSION_MARKER_FAMILIES) as CallerSessionMarkerFamilyName[];

/**
 * Families scrubbed per launched CLI. A caller marker of ANY host is foreign
 * to the new session, whichever CLI it runs, so every CLI scrubs every family;
 * the table stays explicit so a CLI-specific exception is a reviewed change.
 */
export const CALLER_SESSION_SCRUB_BY_CLI: Readonly<Record<string, readonly CallerSessionMarkerFamilyName[]>> = {
  claude: ALL_FAMILIES,
  codex: ALL_FAMILIES,
  agy: ALL_FAMILIES,
  muse: ALL_FAMILIES,
  gemini: ALL_FAMILIES,
  vibe: ALL_FAMILIES,
  opencode: ALL_FAMILIES,
};

function familiesFor(profile: string | undefined): readonly CallerSessionMarkerFamilyName[] {
  return (profile !== undefined ? CALLER_SESSION_SCRUB_BY_CLI[profile] : undefined) ?? ALL_FAMILIES;
}

/** True when `name` is a caller-session marker for a launch of `profile`. */
export function isCallerSessionMarker(name: string, profile?: string): boolean {
  for (const family of familiesFor(profile)) {
    const f: CallerSessionMarkerFamily = CALLER_SESSION_MARKER_FAMILIES[family];
    if (f.exact.includes(name)) return true;
    if (f.prefixes.some((prefix) => name.startsWith(prefix))) return true;
  }
  return false;
}

/**
 * Remove every caller-session marker from a child env record, in place.
 * Returns the removed names (never the values).
 */
export function scrubCallerSessionEnv(
  env: Record<string, string | undefined>,
  profile?: string,
): string[] {
  const removed: string[] = [];
  for (const name of Object.keys(env)) {
    if (isCallerSessionMarker(name, profile)) {
      delete env[name];
      removed.push(name);
    }
  }
  return removed;
}

/**
 * Markers a launcher never stamps for its child: safe to unset inside the
 * child wrapper, after any tmux server env or login script reintroduced them.
 * The h2a markers the launcher stamps itself (class, PTY, token, readiness)
 * are excluded so the wrapper never removes the new session's own identity.
 */
const LAUNCHER_STAMPED = new Set([
  "H2A_SESSION_CLASS",
  "H2A_SESSION_TOKEN",
  // Verified session identity (CLI identity lot 1): the launcher unsets the
  // inherited pair in the pane `env` prefix, then stamps the NEW session's
  // own reference; the wrappers wait on its fiche and must not drop it.
  "H2A_SESSION_REF",
  "H2A_SESSION_PROOF_PATH",
  "H2A_NATIVE_TERMINAL",
  "H2A_NATIVE_PTY_SESSION",
  "H2A_NATIVE_TARGET_SESSION",
  "H2A_NATIVE_FOREGROUND_ROLE",
  "H2A_MCP_READY_FILE",
  "H2A_MCP_READY_NONCE",
]);

/** Exact marker names, all families, minus the ones a launcher stamps. */
export function foreignCallerMarkerNames(): string[] {
  const names: string[] = [];
  for (const family of ALL_FAMILIES) {
    for (const name of CALLER_SESSION_MARKER_FAMILIES[family].exact) {
      if (!LAUNCHER_STAMPED.has(name)) names.push(name);
    }
  }
  return names;
}

/** Marker name prefixes, all families. */
export function callerMarkerPrefixes(): string[] {
  return ALL_FAMILIES.flatMap((family) => [...CALLER_SESSION_MARKER_FAMILIES[family].prefixes]);
}

/**
 * Bash prologue for the CLI wrappers (`LOCAL_WRAPPER`, ...): unset the
 * foreign caller markers right before the CLI exec, on both terminal hosts.
 * Covers a tmux server whose global env was captured from an agent session,
 * and a login/init script that re-exports one. Prefix families are matched
 * over the live environment (`compgen -e`).
 */
export const CALLER_SESSION_SCRUB_PRELUDE = [
  `unset ${foreignCallerMarkerNames().join(" ")}`,
  ...callerMarkerPrefixes().map(
    (prefix) => `for h2a_v in $(compgen -e); do case "$h2a_v" in ${prefix}*) unset "$h2a_v";; esac; done; unset h2a_v`,
  ),
].join("\n");

/**
 * `env -u NAME ...` prefix for a tmux pane command: drops the exact foreign
 * markers (and the prefixed ones present in `callerEnv`) before the wrapper
 * even starts. Launcher-stamped h2a markers are left to the launcher.
 */
export function callerSessionEnvUnsetArgs(
  callerEnv: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const names = new Set(foreignCallerMarkerNames());
  const prefixes = callerMarkerPrefixes();
  for (const name of Object.keys(callerEnv)) {
    if (prefixes.some((prefix) => name.startsWith(prefix))) names.add(name);
  }
  // The caller's own h2a PTY identity and verified session reference are never
  // the new pane's: the launcher stamps the new pair after this `env -u` prefix.
  for (const name of ["H2A_NATIVE_TERMINAL", "H2A_NATIVE_PTY_SESSION", "H2A_NATIVE_TARGET_SESSION", "H2A_NATIVE_FOREGROUND_ROLE", "H2A_SESSION_TOKEN", "H2A_SESSION_REF", "H2A_SESSION_PROOF_PATH"]) {
    names.add(name);
  }
  return [...names].flatMap((name) => ["-u", name]);
}

/**
 * Rate limit for a repeating diagnostic: at most one line per `windowMs` for a
 * given key. The next line of that key reports how many were held back, so a
 * storm stays visible without filling the log (which lives in tmpfs).
 */
export function createDiagnosticRateLimit(windowMs = 60_000, now: () => number = Date.now): (key: string, line: string) => string | undefined {
  const states = new Map<string, { at: number; held: number }>();
  return (key, line) => {
    const at = now();
    let state = states.get(key);
    if (state && at - state.at < windowMs) { state.held++; return undefined; }
    if (!state) {
      if (states.size >= 64) states.clear();
      states.set(key, state = { at, held: 0 });
    }
    const text = state.held > 0 ? `${line} (${state.held} more in the last ${Math.round((at - state.at) / 1000)} s)` : line;
    state.at = at; state.held = 0;
    return `${text}\n`;
  };
}

/** Shared by every MCP server of the process: a central hosts one per attached session. */
export const heartbeatDiagnostic = createDiagnosticRateLimit();

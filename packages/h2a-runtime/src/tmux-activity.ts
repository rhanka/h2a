export const H2A_WAKE_DEFER_ACTIVITY_DEFAULT_MS = 4000;

// A pane id is local to its tmux connection. Keep holds across polls of the
// same driver or watcher, even when the session lookup itself fails.
const holds = new WeakMap<object, Map<string, number>>();

export function deferTmuxActivity(
  scope: object,
  pane: string,
  clients: string | undefined,
  { now = Date.now(), windowMs = H2A_WAKE_DEFER_ACTIVITY_DEFAULT_MS }:
    { now?: number; windowMs?: number } = {},
): boolean {
  if (!Number.isSafeInteger(now) || !Number.isFinite(windowMs)) return true;
  const deadlines = holds.get(scope) ?? new Map<string, number>();
  for (const [target, until] of deadlines) {
    if (until <= now) deadlines.delete(target);
  }

  // Empty stdout means detached. Neither that nor a failed probe can
  // contradict earlier activity. A blank row for an attached client is corrupt.
  let invalid = false;
  if (clients) {
    const wait = Math.max(windowMs, H2A_WAKE_DEFER_ACTIVITY_DEFAULT_MS);
    for (const row of clients.replace(/\n$/, "").split("\n")) {
      const second = Number(row);
      if (!/^[1-9]\d*$/.test(row) || !Number.isSafeInteger(second) || second * 1000 > now) {
        invalid = true;
        continue;
      }
      // The last input may have occurred at the very end of this second.
      const until = (second + 1) * 1000 + wait;
      if (until > (deadlines.get(pane) ?? now)) deadlines.set(pane, until);
    }
  }
  if (deadlines.size) holds.set(scope, deadlines);
  return invalid || deadlines.has(pane);
}

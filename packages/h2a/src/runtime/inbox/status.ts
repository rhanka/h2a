import { canonicalAddress } from "../local-files/paths.js";
import type { LocalStore } from "../local-files/store.js";

export function inboxStatus(store: LocalStore, recipient: string, now = Date.now()) {
  let entries: ReturnType<LocalStore["readInboxEntries"]>;
  try {
    entries = store.readInboxEntries(recipient);
  } catch (error) {
    return { error: `inbox status unavailable: ${(error as Error).message}` };
  }
  let oldest = Infinity;
  let pendingWakeCount = 0;
  for (const entry of entries) {
    const createdAt = Date.parse(entry.envelope.createdAt);
    if (Number.isFinite(createdAt)) oldest = Math.min(oldest, createdAt);
    if (entry.wake === "pending") pendingWakeCount++;
  }
  return {
    unreadCount: entries.length,
    oldestUnreadAgeMs: Number.isFinite(oldest) ? Math.max(0, now - oldest) : null,
    pendingWakeCount,
    ...(canonicalAddress(recipient).startsWith("claude:")
      ? { wakeStatus: "unqualified: no agent-facing notification" }
      : {})
  };
}

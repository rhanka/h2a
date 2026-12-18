import { createHash, createHmac } from "node:crypto";
import { join } from "node:path";
import { FENCE_JOURNAL_NAME, openContentFence } from "../session-content-fence.js";
import type { NativeTerminalControllerLease as Lease } from "./host.js";
export type Command = { id: string; value: string; shareRevision: string; deadline: number } &
  ({ operation: "sx.input"; decision?: never } | { operation: "sx.permission"; decision: "allow-once" | "allow-always" | "deny" });
export interface ChatControl {
  dir: string;
  secret: Uint8Array; // Stable per private journal, independent of controller and alias rotation.
  /** Resolve against this lease's qualified source. Pin the exact pending request or idle prompt. */
  bind(lease: Lease, command: Command): { pendingId?: string; ready(): boolean; apply(): boolean } | undefined;
  /** Synchronously enforce current consent and deadline under the live-share lock. */
  withAuthority(lease: Lease, command: Command, run: () => void): void;
}

export async function reserveChat(control: ChatControl | undefined, lease: Lease, cmd: Command, current: () => boolean) {
  if (!control || !cmd || control.secret.length < 32 || !current() || !Number.isSafeInteger(cmd.deadline) ||
      typeof cmd.shareRevision !== "string" || !cmd.shareRevision || typeof cmd.value !== "string" ||
      typeof cmd.id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(cmd.id)) return;
  const input = cmd.operation === "sx.input";
  if (input ? cmd.decision !== undefined || !cmd.id.startsWith(lease.epoch + ".") || !/^\d+\.[A-Za-z0-9_-]+$/.test(cmd.id) ||
      !cmd.value.trim() || /(?!\n)\p{Cc}/u.test(cmd.value) || Buffer.byteLength(cmd.value) > 8192 :
      cmd.operation !== "sx.permission" || !["allow-once", "allow-always", "deny"].includes(cmd.decision) ||
      !/^[a-f0-9]{64}$/.test(cmd.value)) return;
  const target = control.bind(lease, Object.freeze(cmd));
  const identity = input ? cmd.id : target?.pendingId;
  if (!target || typeof identity !== "string" || !identity || target.ready() !== true) return;
  const scope = [lease.id, lease.generation, lease.incarnation, cmd.operation, identity];
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
  const digest = createHmac("sha256", control.secret).update(JSON.stringify([key, cmd.decision, cmd.value])).digest("hex");
  const { tryAcquireArchiveLock, releaseArchiveLock } = await import("../session-archive.js");
  const lock = tryAcquireArchiveLock(join(control.dir, FENCE_JOURNAL_NAME));
  if (!lock) return;
  try {
    const result = await (await openContentFence(control.dir)).consume({ key, digest });
    if (!result.ok || result.duplicate) return;
  } finally { releaseArchiveLock(lock); }
  let spent = false;
  return () => {
    if (spent) return false;
    spent = true;
    let active = true, applied: boolean | undefined = false;
    try {
      control.withAuthority(lease, cmd, () => {
        if (!active) return;
        active = false;
        if (!current() || target.ready() !== true) return;
        applied = undefined;
        applied = target.apply();
      });
    } finally { active = false; }
    if (typeof applied !== "boolean") throw new Error("chat outcome uncertain");
    return applied;
  };
}

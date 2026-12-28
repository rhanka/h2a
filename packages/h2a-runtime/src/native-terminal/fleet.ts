import { assertNativeTerminalDowngradeSafe, isCanonicalNativeTerminalSocket } from "./socket-path.js";
import type { NativeTerminalClient } from "./client.js";
import type { NativeTerminalSessionState } from "./host.js";
import { NATIVE_TERMINAL_HEALTH_TIMEOUT_MS } from "./protocol.js";
import { setTimeout as delay } from "node:timers/promises";

/** A lock-timeout loser raced a contender that may still be publishing: it
 * earns the same short successor wait as a positively observed live
 * publisher. The coded refusal and the raw EADDRINUSE from the lock acquire
 * are the same contention signal — someone else holds the publication lock.
 * This retries read-only handshakes, never absence proofs or host creation. */
export function publicationContenderObserved(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "H2A_ENDPOINT_LIVE_OWNER"
    || code === "H2A_PUBLICATION_LOCK_TIMEOUT"
    || code === "EADDRINUSE";
}

/** A positively observed publisher — live, or a lock contender that may still
 * be publishing (see publicationContenderObserved) — earns a short
 * publication wait. This retries read-only handshakes, never absence proofs
 * or host creation. */
export async function readNativeTerminalSuccessor<T>(read: () => Promise<T>, publisherObserved: boolean): Promise<T> {
  const deadline = Date.now() + (publisherObserved ? NATIVE_TERMINAL_HEALTH_TIMEOUT_MS : 0);
  for (;;) {
    try { return await read(); }
    catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(10);
    }
  }
}

/** What an inventory needs from a host client: the station passes its own narrow port. */
export type NativeInventoryClient = Pick<NativeTerminalClient, "list" | "close">;

export type NativeInventory<C extends NativeInventoryClient = NativeTerminalClient> = {
  complete: boolean;
  sessions: Array<NativeTerminalSessionState & { socketPath: string }>;
  hosts: Array<{ socketPath: string; client?: C; absent?: true; reason?: string }>;
};

/** Every endpoint contributes separately; duplicate names are evidence. */
export async function collectNativeInventory<C extends NativeInventoryClient = NativeTerminalClient>(
  endpoints: readonly string[],
  connect: (socketPath: string) => Promise<C>,
  proveAbsent?: (socketPath: string, failure: unknown) => Promise<boolean>,
  registryPath?: string,
): Promise<NativeInventory<C>> {
  try {
    for (const socketPath of endpoints.filter(isCanonicalNativeTerminalSocket)) {
      assertNativeTerminalDowngradeSafe(socketPath, registryPath);
    }
  } catch (error) {
    return { complete: false, sessions: [], hosts: endpoints.map(socketPath => ({ socketPath, reason: String(error) })) };
  }
  const results = await Promise.all(
    endpoints.map(async (socketPath) => {
      try {
        const client = await connect(socketPath);
        let sessions;
        try { sessions = await client.list(); }
        catch (error) { client.close(); throw error; }
        return {
          ok: true as const,
          host: { socketPath, client },
          sessions: sessions.map((session) => ({ ...session, socketPath })),
        };
      } catch (error) {
        let publisherObserved = false;
        try {
          if (await proveAbsent?.(socketPath, error)) {
            return { ok: true as const, host: { socketPath, absent: true as const }, sessions: [] };
          }
        } catch (proofError) {
          publisherObserved = publicationContenderObserved(proofError);
          error = new Error(`${error instanceof Error ? error.message : String(error)}; absence proof failed: ${proofError instanceof Error ? proofError.message : String(proofError)}`);
        }
        // A successor can publish while the serialized absence proof waits.
        // Reconnect once before treating that earlier connect failure as unknown.
        try {
          const { client, sessions } = await readNativeTerminalSuccessor(async () => {
            const client = await connect(socketPath);
            try { return { client, sessions: await client.list() }; }
            catch (failure) { client.close(); throw failure; }
          }, publisherObserved);
          return {
            ok: true as const,
            host: { socketPath, client },
            sessions: sessions.map((session) => ({ ...session, socketPath })),
          };
        } catch { /* No healthy successor: preserve the proof's fail-closed diagnostic. */ }
        return {
          ok: false as const,
          host: { socketPath, reason: error instanceof Error ? error.message : String(error) },
          sessions: [],
        };
      }
    }),
  );
  const inventory: NativeInventory<C> = { complete: true, sessions: [], hosts: [] };
  for (const r of results) {
    inventory.hosts.push(r.host);
    inventory.sessions.push(...r.sessions);
    if (!r.ok) inventory.complete = false;
  }
  return inventory;
}

export type NativeOwnerResolution<C extends NativeInventoryClient = NativeTerminalClient> =
  | { state: "found"; socketPath: string; client: C; session: NativeTerminalSessionState }
  | { state: "ambiguous-owner"; sockets: string[] }
  | { state: "unknown"; reason: string }
  | { state: "absent" };

export function resolveNativeOwner<C extends NativeInventoryClient = NativeTerminalClient>(id: string, inventory: NativeInventory<C>, requireComplete = false): NativeOwnerResolution<C> {
  const matches = inventory.sessions.filter(session => session.id === id);
  if (matches.length > 1) return { state: "ambiguous-owner", sockets: matches.map(session => session.socketPath) };
  const session = matches[0];
  if (session && (inventory.complete || !requireComplete)) return { state: "found", session, socketPath: session.socketPath,
    client: inventory.hosts.find(host => host.socketPath === session.socketPath)!.client! };
  if (!inventory.complete) return { state: "unknown", reason: inventory.hosts.filter(host => host.reason)
    .map(host => `${host.socketPath}: ${host.reason}`).join("; ") };
  return { state: "absent" };
}

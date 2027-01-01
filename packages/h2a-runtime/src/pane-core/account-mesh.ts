/**
 * llm-mesh and gateway account probes: the account status llm-mesh exposes, and the session ledger of the
 * gateway. Both see gateway routes only, and neither gives the end of a cooldown yet.
 *
 * Staging area of `@sentropic/pane-core` (fleet). Pure and browser-safe: the host supplies what its facade
 * and its own gateway already returned; nothing here calls a provider.
 */
import type { AccountObservationV1 } from "./account.js";

export const MESH_STATUS_SOURCE = "llm-mesh-status";
export const GATEWAY_LEDGER_SOURCE = "gateway-ledger";

/** What llm-mesh shows of an account: `active`, `cooldown`, `reauth_required` or `disabled`, without a time. */
export type MeshAccountV1 = Readonly<{ accountId: string; status: string }>;

/** A row of the gateway session ledger (`GET /v1/sessions`), reduced to what names an account and its last rate limit. */
export type GatewayLedgerEntryV1 = Readonly<{
  account: Readonly<{ id: string }>; state: string; updatedAt: string;
  lastRateLimit?: Readonly<{ at: string; account: Readonly<{ id: string }> }> | undefined;
}>;

const isTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

/**
 * One observation per account llm-mesh lists, at the time the list was read. `cooldown` carries no reset:
 * the coordinator keeps `cooldownUntil` in memory and the facade does not expose it. `active` reports the
 * account usable again, which lifts a cooldown or a re-authentication this source reported earlier and
 * proves no quota. `disabled` and any other status are not read.
 */
export function meshAccountObservations(accounts: readonly MeshAccountV1[], readAt: number, evidenceRef: string): AccountObservationV1[] {
  const observedAt = new Date(readAt).toISOString();
  return accounts.flatMap((account): AccountObservationV1[] => {
    const signal = account.status === "cooldown" || account.status === "reauth_required" ? account.status : account.status === "active" ? "usable" : undefined;
    if (!signal || typeof account.accountId !== "string" || account.accountId === "") return [];
    return [{ key: account.accountId, signal, observedAt, source: MESH_STATUS_SOURCE, evidenceRef: `${evidenceRef}#${account.accountId}` }];
  });
}

/**
 * The gateway ledger keeps, per session, the account of its last rate limit. A session whose last settled
 * request was rate limited gives a `cooldown` on that account, at the time of the refusal and without a
 * reset. A session that settled a later request without a rate limit reports its account usable again.
 * The ledger's own placeholder for an ambiguous account (`unselected`) names nobody and is skipped.
 */
export function gatewayLedgerObservations(entries: readonly GatewayLedgerEntryV1[], evidenceRef: string): AccountObservationV1[] {
  const named = (id: unknown): id is string => typeof id === "string" && id !== "" && id !== "unselected";
  return entries.flatMap((entry): AccountObservationV1[] => {
    const limit = entry.lastRateLimit;
    if (!limit || !isTime(limit.at)) return [];
    const base = { source: GATEWAY_LEDGER_SOURCE, evidenceRef: `${evidenceRef}#${limit.at}` };
    if (entry.state === "rate-limited") return named(limit.account?.id) ? [{ key: limit.account.id, signal: "cooldown", observedAt: limit.at, ...base }] : [];
    const settledLater = isTime(entry.updatedAt) && Date.parse(entry.updatedAt) > Date.parse(limit.at);
    return settledLater && entry.state === "idle" && named(entry.account?.id) ? [{ key: entry.account.id, signal: "usable", observedAt: entry.updatedAt, ...base }] : [];
  });
}

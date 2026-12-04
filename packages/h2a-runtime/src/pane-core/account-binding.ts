/**
 * Account key binding: which paying account an observation belongs to, and the seats of its pool.
 *
 * Staging area of `@sentropic/pane-core` (fleet). Pure and browser-safe: the host supplies the seat homes
 * it materialized and the reserve as it reads it; nothing here opens a file or knows an h2a path.
 */
import type { AccountObservationV1, AccountStateV1 } from "./account.js";

/** The key of an observation no account could be named for. It is never reduced into a state of its own. */
export const UNKNOWN_ACCOUNT_KEY = "unknown";

/** A seat as the host declares it: the private home its CLI runs under, its reserve reference and its pool (profile). */
export type SeatBindingV1 = Readonly<{ home: string; seatRef: string; profile: string }>;

/** The seat reserve as the host reads it: seats per pool, and seats currently assigned in each. */
export type SeatReserveV1 = Readonly<{ pools: Readonly<Record<string, number>>; assigned: Readonly<Record<string, number>> }>;

/** The seat whose home holds the path of a rollout, transcript or output; the deepest home wins. */
export function seatOfPath(path: string, seats: readonly SeatBindingV1[]): SeatBindingV1 | undefined {
  const inside = (home: string): boolean => path === home || path.startsWith(`${home.replace(/\/+$/, "")}/`);
  return seats.filter((seat) => seat.home !== "" && inside(seat.home)).sort((a, b) => b.home.length - a.home.length)[0];
}

/**
 * Key precedence of the design: the key the provider gave (Codex `limit_id`, so a window shared by several
 * seats appears once), else the seat derived from the home path of the evidence, else `unknown`. The
 * `evidenceRef` of a probe starts with the path it read, which is what places it under a seat home.
 */
export function bindAccountKey(observed: AccountObservationV1, seats: readonly SeatBindingV1[]): AccountObservationV1 {
  if (observed.key !== UNKNOWN_ACCOUNT_KEY) return observed;
  const seat = seatOfPath(observed.evidenceRef, seats);
  return seat ? { ...observed, key: seat.seatRef } : observed;
}

export function bindAccountKeys(observations: readonly AccountObservationV1[], seats: readonly SeatBindingV1[]): AccountObservationV1[] {
  return observations.map((observed) => bindAccountKey(observed, seats));
}

/**
 * `seats {assigned, pool}` of an account row, from the reserve: the pool is the profile of the seat the
 * key names, else of the seat one of its observations was read under. An account bound to no seat, or to
 * a pool the reserve does not hold, carries no seats.
 */
export function withReserveSeats(state: AccountStateV1, observations: readonly AccountObservationV1[], seats: readonly SeatBindingV1[], reserve: SeatReserveV1): AccountStateV1 {
  if (state.key === UNKNOWN_ACCOUNT_KEY) return state;
  const seat = seats.find((candidate) => candidate.seatRef === state.key)
    ?? observations.filter((observed) => observed.key === state.key).map((observed) => seatOfPath(observed.evidenceRef, seats)).find((found) => found !== undefined);
  const pool = seat ? reserve.pools[seat.profile] : undefined;
  return seat && pool !== undefined ? { ...state, seats: { assigned: reserve.assigned[seat.profile] ?? 0, pool } } : state;
}

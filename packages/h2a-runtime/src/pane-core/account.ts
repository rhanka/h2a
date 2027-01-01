/**
 * Account state: one row per paying account, reduced from passive observations.
 *
 * Staging area of `@sentropic/pane-core` (fleet). Pure and browser-safe: probes emit
 * `AccountObservationV1` from evidence the CLIs already write; nothing here calls a provider.
 */
/** `usage`: a quota window reading. `limit`: a provider limit message. `success`: a completed turn. `cleared`: an owner clear. `usable`: a source that reports the account usable again. */
export type AccountSignal = "usage" | "limit" | "success" | "cooldown" | "reauth_required" | "banned" | "cleared" | "usable";

/** `window`: quota window kind (`five_hour`, `weekly`). `usedPercent`: 0 to 100. Times are ISO 8601. `evidenceRef`: where it was read. */
export type AccountObservationV1 = Readonly<{
  key: string; signal: AccountSignal; observedAt: string; source: string; evidenceRef: string;
  window?: string | undefined; usedPercent?: number | undefined; resetsAt?: string | undefined;
}>;

/** In precedence order: the first state that holds wins. */
export type AccountStateName = "banned" | "reauth_required" | "exhausted" | "cooldown" | "near_limit" | "ok" | "unknown";

export type AccountWindowV1 = Readonly<{ kind: string; usedPercent?: number; resetsAt?: string }>;

/** `recheck`: the blocking window has reset and nothing was observed since. `nextResetAt`: null when the reset is unknown. */
export type AccountStateV1 = Readonly<{
  key: string; state: AccountStateName; recheck: boolean; windows: readonly AccountWindowV1[];
  nextResetAt: string | null; resetSoon: boolean; observedAt: string | null; source: string | null;
  seats?: Readonly<{ assigned: number; pool: number }>; lanes?: Readonly<Record<string, number>>;
}>;

/** Station settings: under `100 - nearLimitPercent` left is near the limit; an exhausted account resetting within `resetSoonMinutes` is marked. */
export type AccountSettings = Readonly<{ nearLimitPercent?: number; resetSoonMinutes?: number }>;

export function reduceAccount(key: string, observations: readonly AccountObservationV1[], now: number, settings: AccountSettings = {}): AccountStateV1 {
  const at = (o: AccountObservationV1): number => Date.parse(o.observedAt);
  const own = observations.filter((o) => o.key === key && Number.isFinite(at(o))).sort((a, b) => at(a) - at(b));
  const full = (o: AccountObservationV1): boolean => o.signal === "limit" || (o.signal === "usage" && (o.usedPercent ?? 0) >= 100);
  const good = (o: AccountObservationV1): boolean => o.signal === "success" || (o.signal === "usage" && !full(o));
  const pending = (o: AccountObservationV1): boolean => o.resetsAt === undefined || !(Date.parse(o.resetsAt) <= now);
  const lastAt = (pick: (o: AccountObservationV1) => boolean): number => own.reduce((latest, o) => (pick(o) ? at(o) : latest), -Infinity);
  // A blocking observation holds until a strictly later success on the same key. An owner clear lifts a ban only;
  // a source that reports the account usable again lifts its own cooldown or re-authentication, and proves no quota.
  const freedAt = lastAt(good);
  const standing = (signal: AccountSignal, since = freedAt): AccountObservationV1 | undefined => own.filter((o) => o.signal === signal && at(o) >= since
    && !(signal !== "banned" && own.some((later) => later.signal === "usable" && later.source === o.source && at(later) > at(o)))).at(-1);

  const latest = new Map<string, AccountObservationV1>();
  for (const o of own) if (o.signal === "usage" || o.signal === "limit") latest.set(o.window ?? "", o);
  const blocks = [...latest.values()].filter((o) => full(o) && at(o) >= freedAt);
  const held = blocks.filter(pending);
  const cooldown = standing("cooldown");
  const near = [...latest.values()].some((o) => !full(o) && pending(o) && (o.usedPercent ?? 0) > (settings.nearLimitPercent ?? 90));
  let state: AccountStateName = "unknown";
  if (standing("banned", Math.max(freedAt, lastAt((o) => o.signal === "cleared")))) state = "banned";
  else if (standing("reauth_required")) state = "reauth_required";
  else if (held.length > 0) state = "exhausted";
  else if (cooldown && pending(cooldown)) state = "cooldown";
  else if (blocks.length > 0 || cooldown) state = "unknown";
  else if (near) state = "near_limit";
  else if (own.some(good)) state = "ok";

  const future = (list: readonly AccountObservationV1[]): string | null => list.map((o) => o.resetsAt)
    .filter((reset): reset is string => reset !== undefined && Date.parse(reset) > now).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
  const nextResetAt = state === "exhausted" ? future(held) : state === "cooldown" ? future([cooldown!]) : future([...latest.values()]);
  return {
    key, state, recheck: state === "unknown" && (blocks.length > 0 || cooldown !== undefined),
    windows: [...latest.values()].filter((o) => o.window !== undefined).map((o) => ({ kind: o.window!,
      ...(o.usedPercent !== undefined ? { usedPercent: o.usedPercent } : {}), ...(o.resetsAt !== undefined ? { resetsAt: o.resetsAt } : {}) })),
    nextResetAt, resetSoon: state === "exhausted" && nextResetAt !== null && Date.parse(nextResetAt) - now <= (settings.resetSoonMinutes ?? 30) * 60_000,
    observedAt: own.at(-1)?.observedAt ?? null, source: own.at(-1)?.source ?? null,
  };
}

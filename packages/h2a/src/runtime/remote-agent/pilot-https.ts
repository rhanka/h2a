/**
 * `pilot-https` (rc2 L2): the first link adapter. It carries `pane-link/1` frames to the station route group of one bound
 * server and nowhere else. The path list is closed, one path per frame type, and no path creates an intent (C1). The bearer
 * is read at each request and only ever sent to a URL built from the bound origin and that list; a redirect is refused. A
 * claim is a long poll: the site holds it up to `waitMs` and answers with the next cursor. After anything but a 2xx answer,
 * the next exchange first waits, 1 s doubling to 60 s, so a loop built on the port cannot spin.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { LinkRefusal, LinkTransport, PaneLinkFrame } from "./link-port.js";

export const PILOT_STATION_BASE = "/api/v1/pane/link/v1/station" as const;
export const PILOT_STATION_PATHS: Readonly<Record<PaneLinkFrame["type"], string>> = Object.freeze({
  snapshot: "/snapshot", turns: "/turns", screen: "/screen", claim: "/claim", settle: "/settle"
});
export const PILOT_REQUEST_TIMEOUT_MS = 10_000;
export const PILOT_BACKOFF_FIRST_MS = 1_000;
export const PILOT_BACKOFF_MAX_MS = 60_000;

export type PilotHttpsOptions = Readonly<{
  /** Bound once, origin only: https, or http on loopback. */
  server: string;
  /** The station bearer for that server, read (and refreshed by its owner) at each request; `undefined` when there is none. */
  credential: () => string | undefined | Promise<string | undefined>;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}>;

export function createPilotHttpsTransport(options: PilotHttpsOptions): LinkTransport {
  const { protocol, hostname, origin } = new URL(options.server);
  if (protocol !== "https:" && !(protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname))) throw new Error("pilot-https: the bound server must be https");
  const post = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }).catch(() => undefined));
  const closed = new AbortController();
  let failures = 0;
  const fail = (reason: string): LinkRefusal => { failures += 1; return { ok: false, reason: closed.signal.aborted ? "link-closed" : reason }; };
  return {
    async exchange(frame) {
      const path = Object.hasOwn(PILOT_STATION_PATHS, frame.type) ? PILOT_STATION_PATHS[frame.type] : undefined;
      if (path === undefined) return { ok: false, reason: "unknown-frame" };
      if (failures > 0) await sleep(Math.min(PILOT_BACKOFF_MAX_MS, PILOT_BACKOFF_FIRST_MS * 2 ** (failures - 1)), closed.signal);
      const token = closed.signal.aborted ? undefined : await Promise.resolve().then(options.credential).catch(() => undefined);
      if (!token) return fail("sign-in-required");
      const timeout = PILOT_REQUEST_TIMEOUT_MS + (frame.type === "claim" ? Math.min(PILOT_BACKOFF_MAX_MS, Math.max(0, frame.waitMs)) : 0);
      try {
        const res = await post(`${origin}${PILOT_STATION_BASE}${path}`, {
          method: "POST", redirect: "error", signal: AbortSignal.any([closed.signal, AbortSignal.timeout(timeout)]),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(frame)
        });
        const body: unknown = await (res.ok ? res.json() : res.body?.cancel());
        if (!res.ok) return fail(`http-${res.status}`);
        failures = 0;
        return body;
      } catch {
        return fail("link-unavailable");
      }
    },
    close: async () => closed.abort()
  };
}

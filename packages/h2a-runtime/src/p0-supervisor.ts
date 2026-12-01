/**
 * Permanent workstation supervisor for P0 (`ARCH.md §3 L5`).
 *
 * Independent of attached station views: with zero views attached, an
 * unexpected exit of `swarm` or `K8s` triggers a single bounded-backoff
 * recovery sequence with observable failure state. A manual owner stop
 * suspends without any relaunch loop, lets the rest of the startup order
 * pass, and stays visibly signaled.
 *
 * Effects (`probe`, `launch`, `readRegistry`) are injected so tests run on
 * simulated PTYs with an isolated HOME. Production callers wire the native
 * inventory + registry readers and the native launcher.
 */

import type { LocalPin } from "./config.js";
import {
  atomicClaimL5,
  decideP0Recovery,
  newestAdmittedHeadIsProvenDead,
  recoveryAllowedForOriginalDelegator,
  releaseClaimL5,
  type L5Head,
} from "./portfolio-l5.js";

export type P0Pin = { convId: string; label: string };
export type P0ProbeState = "live" | "dead" | "unknown";

export type P0SupervisorDeps = {
  owner: string;
  nodeId: string;
  h2aRoot: string;
  pins: readonly P0Pin[];
  verifiedLocalOwner: boolean;
  maxAttempts?: number;
  now?: () => number;
  probe: (pin: P0Pin) => P0ProbeState;
  headsFor: (pin: P0Pin) => readonly L5Head[];
  readRegistry: () => readonly {
    convId?: string;
    restorePolicy?: string;
    stopIntent?: { state?: string };
    delegatorInstance?: string;
    delegationOrigin?: unknown;
    delegatorTmuxSession?: string;
    parent?: unknown;
  }[];
  launch: (pin: P0Pin, generation: string) => { ok: boolean; reason: string; opId?: string };
};

export type P0PinState = {
  convId: string;
  label: string;
  status: "live" | "recovering" | "suspended-manual" | "failed" | "unknown" | "o2-pending";
  attempt: number;
  nextRetryMs?: number;
  lastReason: string;
  delegator?: string;
  launches: number;
};

export class P0Supervisor {
  readonly #deps: P0SupervisorDeps;
  readonly #state = new Map<string, P0PinState>();
  readonly #nextEligibleAt = new Map<string, number>();
  readonly #kept = new Map<string, { key: { owner: string; nodeId: string; agent: string; scope: string; generation: string }; opId: string }>();

  constructor(deps: P0SupervisorDeps) {
    this.#deps = deps;
    const now = deps.now ? deps.now() : Date.now();
    for (const pin of deps.pins) {
      this.#state.set(pin.convId, {
        convId: pin.convId,
        label: pin.label,
        status: "unknown",
        attempt: 0,
        lastReason: "init",
        launches: 0,
      });
      this.#nextEligibleAt.set(pin.convId, now);
    }
  }

  getState(): P0PinState[] {
    return [...this.#state.values()].map((s) => ({ ...s }));
  }

  /** One watchdog tick (bounded, side-effecting only via injected `launch`). */
  tick(): P0PinState[] {
    const now = this.#deps.now ? this.#deps.now() : Date.now();
    const registry = this.#deps.readRegistry() as Parameters<
      typeof decideP0Recovery
    >[0]["registryEntries"];
    for (const pin of this.#deps.pins) {
      const st = this.#state.get(pin.convId)!;
      const probe = this.#deps.probe(pin);
      if (probe === "live") {
        st.status = "live";
        st.attempt = 0;
        delete st.nextRetryMs;
        st.lastReason = "probe-live";
        this.#nextEligibleAt.set(pin.convId, now);
        // Observed live: the live state now guards the pin; release the kept
        // claim so a later death claims anew without waiting for the TTL.
        const kept = this.#kept.get(pin.convId);
        if (kept !== undefined) {
          releaseClaimL5(this.#deps.h2aRoot, kept.key, kept.opId);
          this.#kept.delete(pin.convId);
        }
        continue;
      }
      if (probe === "unknown") {
        st.status = "unknown";
        st.lastReason = "probe-unknown";
        continue;
      }
      // Proven dead (simulated or observed): manual suspends first.
      const decision = decideP0Recovery({
        pin: pin as LocalPin,
        registryEntries: registry,
        attempt: st.attempt,
        maxAttempts: this.#deps.maxAttempts ?? 6,
      });
      if (decision.action === "suspended-manual") {
        st.status = "suspended-manual";
        st.lastReason = "stopped-by-owner";
        delete st.nextRetryMs;
        continue;
      }
      if (decision.action === "failed") {
        st.status = "failed";
        st.lastReason = decision.reason;
        delete st.nextRetryMs;
        continue;
      }
      // Head + O2 gates before any creation.
      const heads = this.#deps.headsFor(pin);
      const head = newestAdmittedHeadIsProvenDead(pin.convId, heads);
      if (!head.provenDead) {
        st.status = "unknown";
        st.lastReason = head.reason;
        continue;
      }
      const gate = recoveryAllowedForOriginalDelegator({
        pin: pin as LocalPin,
        heads,
        registryEntries: registry,
      });
      if (!gate.allowed) {
        st.status = "o2-pending";
        st.lastReason = gate.reason;
        if (gate.delegator !== undefined) st.delegator = gate.delegator;
        else delete st.delegator;
        continue;
      }
      const eligibleAt = this.#nextEligibleAt.get(pin.convId) ?? now;
      if (now < eligibleAt) {
        st.status = "recovering";
        st.nextRetryMs = eligibleAt - now;
        st.lastReason = `backoff-attempt-${String(st.attempt)}`;
        continue;
      }
      const generation =
        typeof head.newest?.generation === "number"
          ? `g${String(head.newest.generation)}`
          : "g0";
      const claim = atomicClaimL5(
        this.#deps.h2aRoot,
        {
          owner: this.#deps.owner,
          nodeId: this.#deps.nodeId,
          agent: pin.label,
          scope: pin.convId,
          generation,
        },
        ...(this.#deps.now !== undefined ? [{ now: this.#deps.now }] : []),
      );
      if (!claim.claimed) {
        st.status = "recovering";
        st.lastReason = claim.reason;
        // Already claimed elsewhere: back off without counting an attempt.
        this.#nextEligibleAt.set(pin.convId, now + 5_000);
        st.nextRetryMs = 5_000;
        continue;
      }
      const launched = this.#deps.launch(pin, generation);
      if (launched.ok) {
        st.status = "recovering";
        st.attempt += 1;
        st.launches += 1;
        st.lastReason = `launched-${generation}`;
        this.#kept.set(pin.convId, {
          key: {
            owner: this.#deps.owner,
            nodeId: this.#deps.nodeId,
            agent: pin.label,
            scope: pin.convId,
            generation,
          },
          opId: claim.opId,
        });
        const wait = decision.waitMs;
        this.#nextEligibleAt.set(pin.convId, now + wait);
        st.nextRetryMs = wait;
      } else {
        st.status = "recovering";
        st.attempt += 1;
        st.lastReason = launched.reason;
        // Post-exec failure releases the generation so a later tick (or a
        // peer supervisor after TTL) may retry; the backoff paces retries.
        releaseClaimL5(
          this.#deps.h2aRoot,
          {
            owner: this.#deps.owner,
            nodeId: this.#deps.nodeId,
            agent: pin.label,
            scope: pin.convId,
            generation,
          },
          claim.opId,
        );
        const wait = decision.waitMs;
        this.#nextEligibleAt.set(pin.convId, now + wait);
        st.nextRetryMs = wait;
        if (st.attempt >= (this.#deps.maxAttempts ?? 6)) {
          st.status = "failed";
          st.lastReason = "p0-recovery-exhausted";
          delete st.nextRetryMs;
        }
      }
    }
    return this.getState();
  }
}

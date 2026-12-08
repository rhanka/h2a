/**
 * H2A-RA r4 (BRIEF §8 "The native host independently requires: valid active
 * runner + current authenticated trunk identity + unexpired broker-generation
 * authority + … exact native session identity + current share revision +
 * qualified clock + no local deny or kill state", §5.5):
 *
 * THE single check the effect boundary calls, composing every authority that
 * must hold at once:
 *
 * 1. the durable runner authority (§8, §10) — an exact tuple that has not
 *    expired and whose runner still owns the lock;
 * 2. the runner's SERVING latch (§6.3) — a latched runner serves nothing;
 * 3. the published qualified clock anchor — a deadline is only judgeable on a
 *    clock the host has sampled;
 * 4. the session's current share opt-in (§5.4, §5.6) — the exact triple and,
 *    when the frame names one, the exact share revision.
 *
 * Every layer answers a refusal; none throws. The purpose is that the boundary
 * asks ONE question, so a future caller cannot satisfy a subset of the
 * requirements by wiring only one of the pieces.
 */

import { readPublishedQualifiedClock } from "./qualified-clock-anchor.js";
import {
  readShareOptIn,
  withShareGateDecision,
  type ShareGateFailureReason
} from "./share-allowlist.js";
import {
  isRunnerAuthorityCurrent,
  readRunnerAuthority,
  type RunnerAuthorityStoreOptions
} from "./runner-authority-store.js";
import { readRemoteControlServingState } from "./serving-state.js";
import type { RunnerAuthorityCheck, RunnerAuthorityDecision, RunnerAuthorityRequest } from "./runner-authority.js";
import type { RemoteRunnerAuthorityIds } from "./authority-ids.js";

export interface NativeEffectGateOptions extends RunnerAuthorityStoreOptions {
  readonly root: string;
  /**
   * The authenticated trunk identity this workstation serves under. Without it
   * the durable record alone would be enough, and a record left by another
   * broker generation would authorize effects for a link this host does not
   * hold.
   */
  readonly identity?: RemoteRunnerAuthorityIds;
}

/** Why the gate refused, over and above the per-store reasons. */
export type NativeEffectGateRefusal =
  | "serving-disabled"
  | "clock-anchor-absent"
  | "clock-anchor-invalid"
  | ShareGateFailureReason;

/**
 * Build the gate for a runner from its own store locations, taking the
 * authenticated identity from the durable record the runner itself published.
 *
 * This is what the native host wires into the terminal bridge: the identity is
 * read once from the record `ready` published, so the boundary never holds a
 * copy that a later generation could leave stale — the record is re-read on
 * every check, and a generation change invalidates the identity here too.
 * Call it after `ready`; before that there is no identity and the gate denies.
 */
export function createRunnerEffectGate(
  options: RunnerAuthorityStoreOptions & { readonly root: string }
): RunnerAuthorityCheck {
  const read = readRunnerAuthority(options);
  const identity =
    read.state === "valid"
      ? {
          brokerGeneration: read.record.brokerGeneration,
          bootId: read.record.bootId,
          trunkId: read.record.trunkId
        }
      : undefined;
  return createNativeEffectGate({ ...options, ...(identity !== undefined ? { identity } : {}) });
}

/**
 * Build the `RunnerAuthorityCheck` the terminal input asks in the same
 * synchronous turn as the PTY dispatch.
 */
export function createNativeEffectGate(options: NativeEffectGateOptions): RunnerAuthorityCheck {
  return (request: RunnerAuthorityRequest): RunnerAuthorityDecision => {
    // 1. The runner authority. An unwired identity is not "trust the store":
    // the store's own tuple is what the caller must match, so a gate built
    // without one checks only existence and deadline.
    if (options.identity !== undefined) {
      const authority = isRunnerAuthorityCurrent(options.identity, options);
      if (!authority.valid) return { allowed: false, reason: authority.reason };
    } else {
      // No identity wired: the record itself still has to exist, parse, be
      // unexpired and belong to a runner that still owns the lock. Asking the
      // checker about the record's OWN tuple validates exactly that, so the
      // refusal it produces is already the right one — never rewrite it.
      const record = readRunnerAuthority(options);
      if (record.state !== "valid") return { allowed: false, reason: record.reason };
      const authority = isRunnerAuthorityCurrent(
        {
          brokerGeneration: record.record.brokerGeneration,
          bootId: record.record.bootId,
          trunkId: record.record.trunkId
        },
        options
      );
      if (!authority.valid) return { allowed: false, reason: authority.reason };
    }

    // 2. The runner-wide serving latch (§6.3). Checked before anything per
    // session: a latched runner serves nothing at all.
    if (!readRemoteControlServingState(options.root).serving) {
      return { allowed: false, reason: "serving-disabled" };
    }

    // 3. The qualified clock the deadlines were matched to. Without an anchor
    // there is no sample a deadline can be judged on, so nothing dispatches.
    const anchor = readPublishedQualifiedClock({ root: options.root });
    if (anchor.state === "absent") return { allowed: false, reason: "clock-anchor-absent" };
    if (anchor.state === "invalid") return { allowed: false, reason: "clock-anchor-invalid" };

    // 4. The share the session lives under, re-read under the shared lock. The
    // effect passed to `enqueue` is empty on purpose: the boundary performs its
    // own dispatch after the gate returns, and running it inside this critical
    // section would let a revocation block a PTY write it already authorized.
    const entry = readShareOptIn({ sid: request.sid, configDir: options.configDir, env: options.env });
    const gate = withShareGateDecision(
      {
        sid: request.sid,
        hostGeneration: request.generation,
        incarnation: request.incarnation,
        ...(request.shareRevision !== undefined ? { shareRevision: request.shareRevision } : {}),
        ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
        ...(options.env !== undefined ? { env: options.env } : {})
      },
      () => {}
    );
    if (!gate.allowed) return { allowed: false, reason: gate.reason };
    // A `sid` with no entry at all is not shared: `withShareGateDecision`
    // answers `stale-incarnation`, and an entry that exists but names another
    // revision cannot slip through the three-field match above.
    if (entry === undefined) return { allowed: false, reason: "stale-incarnation" };
    return { allowed: true };
  };
}

/**
 * REVUE PR #691 P0-2: the one place `h2a remote up` builds the native effect
 * boundary.
 *
 * Before this module, `createNativeEffectGate` existed and was tested on its
 * own, `createRemoteUpRunner` took a `runnerAuthority` option nobody supplied,
 * and `TrunkClient.getRunnerAuthority()` returned a value nobody read. The
 * result in production was the opposite of the guarantee the boundary is for:
 * `terminal-input.ts` fell back to `denyAllRunnerAuthority`, so EVERY remote
 * effect was refused -- a dead feature that looked like a wired gate.
 *
 * This module is the wiring, not another gate. It composes the pieces that
 * already exist so that `up`, the runner and the PTY boundary cannot disagree
 * about who authorizes an effect:
 *
 * 1. ONE gate, built from the runner's own store locations after the durable
 *    authority exists. The gate re-reads the record on every check, so the
 *    identity is never a copy a later generation could leave stale.
 * 2. ONE consumer, the terminal bridge, holding the terminal input that asks
 *    that gate in the same synchronous turn as the PTY dispatch.
 * 3. ONE getter, so a check installed after `up` is honoured and a check
 *    withdrawn is not: the boundary asks `getRunnerAuthority()` each time
 *    rather than keeping the function it saw at construction.
 */

import type { CatalogueProjector } from "./catalogue-watch.js";
import { createNativeEffectGate } from "./native-effect-gate.js";
import type { RunnerAuthorityCheck } from "./runner-authority.js";
import type { RunnerAuthorityStoreOptions } from "./runner-authority-store.js";
import { createTerminalBridge, type TerminalBridge, type TerminalBridgeOptions } from "./terminal-bridge.js";
import { createTerminalInput, type TerminalInputOptions } from "./terminal-input.js";
import type { TrunkTerminalConsumer } from "./trunk-client.js";

/**
 * The catalogue the bridge reads. In production this is
 * `createCatalogueProjector`; a caller that has none cannot share a session at
 * all, so the wiring refuses to invent one.
 */
export type RemoteUpCatalogue = Pick<
  CatalogueProjector,
  "resolveOpen" | "withShareAllowed" | "onUnavailable"
>;

export interface RemoteUpNativeEffectsOptions extends RunnerAuthorityStoreOptions {
  /** The store root: link status, kill flag, serving latch, clock anchor. */
  readonly root: string;
  readonly catalogue: RemoteUpCatalogue;
  /** The per-account scope the terminal input logs under. */
  readonly scope: string;
  /** The terminal bridge's own knobs, minus the ones this wiring owns. */
  readonly bridge?: Omit<TerminalBridgeOptions, "catalogue" | "input">;
  /** The terminal input's own knobs, minus the ones this wiring owns. */
  readonly input?: Omit<TerminalInputOptions, "root" | "scope" | "withShareAllowed" | "runnerAuthority">;
  /**
   * Where the boundary reads the current gate. Defaults to the gate this
   * function builds; `up` passes the runner client's
   * `getRunnerAuthority()` so the boundary follows the live link.
   */
  readonly readRunnerAuthority?: () => RunnerAuthorityCheck | undefined;
}

export interface RemoteUpNativeEffects {
  /** The consumer `up` hands to the trunk client. */
  readonly terminalConsumer: TrunkTerminalConsumer;
  /** The check `up` hands to the runner, so both sides share one object. */
  readonly runnerAuthority: RunnerAuthorityCheck;
  dispose(): void;
}

/**
 * Build the native effect boundary for one `up`.
 *
 * Fail-closed by default: with no published authority the gate denies, and with
 * no gate at all the boundary denies. Nothing here makes an effect possible
 * that the gate would refuse.
 */
export function createRemoteUpNativeEffects(
  options: RemoteUpNativeEffectsOptions
): RemoteUpNativeEffects {
  const gate = createNativeEffectGate({
    ...options,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {})
  });
  // The boundary asks this on every effect, so a gate installed or withdrawn
  // after construction is honoured. `?? gate` keeps the built gate as the
  // floor: a client that answers nothing authorizes nothing new.
  const readRunnerAuthority = options.readRunnerAuthority ?? (() => gate);

  const input = createTerminalInput({
    ...(options.input ?? {}),
    root: options.root,
    scope: options.scope,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    withShareAllowed: (sid, enqueue) => options.catalogue.withShareAllowed(sid, enqueue),
    runnerAuthority: (request) => {
      const current = readRunnerAuthority();
      // An absent check is not "trust the built gate": it is a link that
      // published no authority, which authorizes nothing.
      if (current === undefined) return { allowed: false, reason: "no-runner-authority" };
      return current(request);
    }
  } as TerminalInputOptions);

  const bridge: TerminalBridge = createTerminalBridge({
    ...(options.bridge ?? {}),
    catalogue: options.catalogue,
    input
  });

  return {
    terminalConsumer: bridge,
    runnerAuthority: gate,
    dispose() {
      bridge.dispose();
    }
  };
}

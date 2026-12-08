/**
 * REVUE PR #691 P0-2: the CLI side of `h2a remote up`.
 *
 * `cli.ts` holds no transport, so this module owns the one process-wide runner
 * the `up` verb starts and `down`/`kill` stop. It does three things and nothing
 * else:
 *
 * 1. build the runner with the native effect boundary the PTY asks
 *    (`createRemoteUpNativeEffects`), so `up` and the boundary cannot disagree;
 * 2. hand the runner's own gate to the trunk client, so the check the boundary
 *    consults is read LIVE from the link rather than copied at construction;
 * 3. report the runner's real answer. A missing contract provider or a missing
 *    transport is a named refusal, never a silent `ok` -- the review's finding
 *    was precisely a verb that claimed to start something it never started.
 */

import type { RunnerAuthorityCheck } from "./runner-authority.js";
import type { RemoteControlRunnerStart } from "./service.js";
import { createCatalogueProjector } from "./catalogue-watch.js";
import { enableRemoteControlServing } from "./serving-state.js";
import type {
  TrunkCatalogueSource,
  TrunkConnector,
  TrunkContractProvider,
  TrunkTerminalConsumer
} from "./trunk-client.js";
import { createWebSocketTrunkConnector } from "./trunk-websocket.js";
import { createRemoteUpNativeEffects, type RemoteUpCatalogue } from "./up-native-effects.js";
import { createRemoteUpRunner, type RemoteUpRunner } from "./up-runner.js";
import type { TerminalBridgeOptions } from "./terminal-bridge.js";

export interface CliUpRunnerOptions {
  readonly root: string;
  readonly configDir?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The transport; production passes `createWebSocketTrunkConnector()`. */
  readonly connector?: TrunkConnector;
  readonly contract?: TrunkContractProvider;
  /** What the trunk client publishes (watch, revocations, instance status). */
  readonly catalogueSource?: TrunkCatalogueSource;
  /** What the PTY boundary asks before an effect. */
  readonly catalogue?: RemoteUpCatalogue;
  readonly scope?: string;
  /** Injected by tests: the native host the bridge talks to. */
  readonly bridge?: Omit<TerminalBridgeOptions, "catalogue" | "input">;
}

let active: {
  readonly runner: RemoteUpRunner;
  readonly dispose: () => void;
} | null = null;

/** The runner `up` started, for `status` and for the tests that drive it. */
export function activeRemoteUpRunner(): RemoteUpRunner | null {
  return active?.runner ?? null;
}

/**
 * The pieces `up` needs that this repository ALREADY produces, gathered from
 * the modules the brief names (BRIEF §2 and §4, "reuse the existing Node 22
 * WebSocket trunk client").
 *
 * What is wired here, with the producer it reuses:
 *
 * - `connector`  <- `createWebSocketTrunkConnector()` (trunk-websocket.ts:60)
 * - `catalogue`  <- `createCatalogueProjector()` (catalogue-watch.ts:220), which
 *                   also satisfies `TrunkCatalogueSource`, so it serves as both
 *                   the trunk's catalogue and the PTY boundary's allowlist.
 *
 * What is NOT wired, and why it is not invented here: `contract`. A
 * `TrunkContractProvider` (trunk-client.ts:206) has no producer anywhere under
 * the package sources -- only its interface and the compiled declarations. Its
 * methods (`encodeFrame`, `decodeFrame`, `canonicalAuthBytes`,
 * `planCatalogueSnapshot`, ...) implement the wire's canonical JCS encoding and
 * the frozen authentication payload; writing one here would mean choosing a
 * wire format the brief does not specify. `startRemoteUpRunnerForCli` refuses
 * `up-wiring-incomplete` until a caller supplies it, which is the honest state:
 * interface only, not wired.
 */
export function productionUpWiring(options: {
  readonly root: string;
  readonly configDir?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Pick<CliUpRunnerOptions, "connector" | "catalogue" | "catalogueSource"> {
  const catalogue = createCatalogueProjector({
    root: options.root,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env: options.env
  });
  return {
    connector: createWebSocketTrunkConnector(),
    catalogue,
    catalogueSource: catalogue
  };
}

/**
 * Start the authoritative runner for this workstation.
 *
 * The serving latch is cleared FIRST, and only here: a fresh interactive `up` is
 * the one path the review allows back out of `serving.json` (P2-1). Clearing it
 * before the link opens means a runner that fails to start leaves the latch
 * exactly as it found it, which stays fail-closed.
 */
export function startRemoteUpRunnerForCli(options: CliUpRunnerOptions): RemoteControlRunnerStart {
  if (active !== null) {
    return { ok: true, reason: "already-running" };
  }
  const missing: string[] = [];
  if (options.connector === undefined) missing.push("trunk transport");
  if (options.contract === undefined) missing.push("static contract provider");
  if (options.catalogueSource === undefined) missing.push("catalogue source");
  if (options.catalogue === undefined) missing.push("catalogue projector");
  if (
    options.connector === undefined ||
    options.contract === undefined ||
    options.catalogueSource === undefined ||
    options.catalogue === undefined
  ) {
    // Honest refusal: without these there is no link, and reporting `ok` would
    // be the exact defect under review. The message names ONLY what is missing,
    // so an operator (and a test) can tell a wiring that is absent from one that
    // is absent but for a single piece.
    return {
      ok: false,
      reason: "up-wiring-incomplete",
      message: `h2a remote up: the runner needs ${missing.join(", ")}`
    };
  }
  const effects = createRemoteUpNativeEffects({
    root: options.root,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env: options.env,
    catalogue: options.catalogue,
    scope: options.scope ?? "local",
    ...(options.bridge !== undefined ? { bridge: options.bridge } : {}),
    // The boundary asks the RUNNER on every effect, so a gate the runner
    // installs after `up` is honoured and one it withdrew is not.
    readRunnerAuthority: (): RunnerAuthorityCheck | undefined => activeRunnerGate()
  });
  const runner = createRemoteUpRunner({
    root: options.root,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env: options.env,
    connector: options.connector,
    contract: options.contract,
    catalogue: options.catalogueSource,
    terminalConsumer: effects.terminalConsumer as TrunkTerminalConsumer,
    runnerAuthority: effects.runnerAuthority
  });
  // REVUE DELTA PR #691 B.4: the slot is published BEFORE the link opens. A
  // runner whose client is still null reads its gate through
  // `runner.effectGate`, which falls back to the gate `up` built — so the
  // boundary asks that gate for the whole handshake instead of answering
  // `no-runner-authority` until the WSS connection is established.
  active = {
    runner,
    dispose: () => effects.dispose()
  };
  const started = runner.start();
  if (!started.ok) {
    active = null;
    effects.dispose();
    return { ok: false, ...(started.reason !== undefined ? { reason: started.reason } : {}) };
  }
  enableRemoteControlServing(options.root);
  return { ok: true, pid: process.pid, servingRestored: true };
}

/** The gate the live link published, or `undefined` once the runner is gone. */
function activeRunnerGate(): RunnerAuthorityCheck | undefined {
  return active?.runner.effectGate;
}

/** Stop the runner `up` started. Idempotent: a second `down` is not an error. */
export function stopRemoteUpRunnerForCli(reason = "down"): boolean {
  if (active === null) return false;
  active.runner.stop(reason);
  active.dispose();
  active = null;
  return true;
}

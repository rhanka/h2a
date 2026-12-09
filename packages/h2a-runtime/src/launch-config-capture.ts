/**
 * « r3 »/« r5 » — the launch configuration a session was started with, and the
 * tri-state that decides whether it may be replayed.
 *
 * Two facts do not survive a restart today: the Claude `--remote-control <name>`
 * a launch carried (recorded nowhere durable — §2.3) and an explicit
 * `H2A_NATIVE_SESSION_MEMORY_MAX` byte override (read from the child env at
 * spawn, recorded nowhere, so a launch-time-only override is lost on respawn).
 * Both are captured at launch and replayed verbatim later.
 *
 * The tri-state is the point: a session predating capture is `unknown-legacy`
 * and its missing fields mean "never recorded", NEVER "verified absent" —
 * reading an absence as a decision would silently drop a name (or a cap) the
 * owner really launched with.
 */
export const MEMORY_MAX_ENV = "H2A_NATIVE_SESSION_MEMORY_MAX";

/** Same shape `localResumeArgs` enforces before the flag can reach argv. */
const REMOTE_CONTROL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export function isRemoteControlName(value: string | undefined): value is string {
  return value !== undefined && REMOTE_CONTROL_NAME_RE.test(value);
}

export type LaunchConfigState =
  | "verified-present"
  | "verified-absent"
  | "unknown-legacy";

/**
 * What the codec reads: the tri-state fields the capture stamps on a registry
 * row. Structural, so the codec is total over a row that predates them.
 */
export type LaunchConfigFields = Readonly<{
  launchConfigCapturedAt?: string;
  remoteControlName?: string | null;
  memoryMaxBytes?: number | null;
}>;

export type LaunchConfig = Readonly<{
  state: LaunchConfigState;
  /** `null` = verified absent, `undefined` = never recorded. */
  remoteControlName: string | null | undefined;
  /** `null` = verified absent, `undefined` = never recorded. */
  memoryMaxBytes: number | null | undefined;
}>;

export type LaunchConfigReplay =
  | Readonly<{
      state: "verified-present";
      remoteControlName: string | null;
      env: Readonly<Record<string, string>>;
    }>
  | Readonly<{
      state: "verified-absent";
      remoteControlName: null;
      env: Readonly<Record<string, string>>;
    }>
  | Readonly<{ state: "config-unknown"; reason: "unknown-legacy" }>;

/**
 * Read the tri-state off a registry row: no capture stamp is the legacy state.
 * Field values only decide presence/absence once a capture was recorded.
 */
export function readLaunchConfig(entry: LaunchConfigFields): LaunchConfig {
  if (entry.launchConfigCapturedAt === undefined) {
    return {
      state: "unknown-legacy",
      remoteControlName: undefined,
      memoryMaxBytes: undefined,
    };
  }
  const remoteControlName = entry.remoteControlName ?? null;
  const memoryMaxBytes = entry.memoryMaxBytes ?? null;
  return {
    state:
      remoteControlName === null && memoryMaxBytes === null
        ? "verified-absent"
        : "verified-present",
    remoteControlName,
    memoryMaxBytes,
  };
}

/**
 * What a rebuilt launch may emit. `unknown-legacy` refuses the automatic act
 * (`needs-attention (config-unknown)`); the manual path stays available and
 * states the name/cap as unrecorded.
 */
export function replayLaunchConfig(config: LaunchConfig): LaunchConfigReplay {
  if (config.state === "unknown-legacy") {
    return { state: "config-unknown", reason: "unknown-legacy" };
  }
  const env: Record<string, string> = {};
  if (config.memoryMaxBytes !== null && config.memoryMaxBytes !== undefined) {
    env[MEMORY_MAX_ENV] = String(config.memoryMaxBytes);
  }
  if (config.state === "verified-absent") {
    return { state: "verified-absent", remoteControlName: null, env };
  }
  return {
    state: "verified-present",
    remoteControlName: config.remoteControlName ?? null,
    env,
  };
}

/**
 * Remote-control enable flag — delegates directly to the R1 resolver in
 * `@sentropic/cluster-mesh/workstation/consent` (default-on: unset, empty, or
 * `1` => ON; explicit off values `0`, `false`, `off`, `no`, `disabled` or
 * unknown values => OFF; `H2A_REMOTE_OFF` always wins).
 */

import {
  REMOTE_CONTROL_DISABLED_MESSAGE,
  REMOTE_CONTROL_DISABLED_REASON,
  REMOTE_CONTROL_ENV,
  REMOTE_CONTROL_OFF_ENV,
  assertRemoteControlEnabled as assertRemoteControlEnabledCore,
  isRemoteControlKilledByEnv as isRemoteControlKilledByEnvCore,
  resolveRemoteControlEnabled
} from "@sentropic/cluster-mesh/workstation/consent";

export {
  REMOTE_CONTROL_ENV,
  REMOTE_CONTROL_OFF_ENV,
  REMOTE_CONTROL_DISABLED_REASON,
  REMOTE_CONTROL_DISABLED_MESSAGE,
  resolveRemoteControlEnabled
};

export function isRemoteControlEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  // Delegate flag policy to R1's resolver while isolating H2A_REMOTE_OFF so
  // status/link callers distinguish env-kill (`isRemoteControlKilledByEnv`)
  // from explicit flag disable.
  return resolveRemoteControlEnabled({ ...env, [REMOTE_CONTROL_OFF_ENV]: undefined });
}

export function isRemoteControlKilledByEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return isRemoteControlKilledByEnvCore(env);
}

export function assertRemoteControlEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): void {
  assertRemoteControlEnabledCore(env);
}

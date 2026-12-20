/**
 * Remote-control enable flag (default on as of PR-A / A2).
 *
 * Unset, empty (whitespace-only) or `1` enables remote control. Explicit off
 * values (`0`, `false`, `off`, `no`, `disabled`) and any unknown value disable
 * it. The environment kill switch `H2A_REMOTE_OFF` and the local kill flag
 * still override this enable flag.
 *
 * Q-07 (human boundary): the refusal text names the site-side approval as the
 * human boundary, so callers reuse the same wording instead of inventing a
 * second boundary story.
 */

export const REMOTE_CONTROL_ENV = "H2A_REMOTE_CONTROL" as const;
export const REMOTE_CONTROL_OFF_ENV = "H2A_REMOTE_OFF" as const;
export const REMOTE_CONTROL_DISABLED_REASON = "remote-control-disabled" as const;
export const REMOTE_CONTROL_DISABLED_MESSAGE =
  "remote control is disabled (H2A_REMOTE_CONTROL=0 or unrecognized value); site-side approval is the human boundary" as const;

export function isRemoteControlEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  const raw = env[REMOTE_CONTROL_ENV];
  if (raw === undefined) return true;
  const norm = raw.trim().toLowerCase();
  return norm === "" || norm === "1";
}

export function isRemoteControlKilledByEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  const v = env[REMOTE_CONTROL_OFF_ENV];
  if (v === undefined) return false;
  const norm = v.trim().toLowerCase();
  return norm !== "" && norm !== "0" && norm !== "false";
}

export function assertRemoteControlEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): void {
  if (!isRemoteControlEnabled(env)) {
    throw new Error(REMOTE_CONTROL_DISABLED_MESSAGE);
  }
}

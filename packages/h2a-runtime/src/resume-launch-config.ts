import { isRemoteControlName } from "./launch-config-capture.js";

/**
 * What a RESUME launch actually decided, in the shape `captureLaunchConfig`
 * takes.
 *
 * A resume decided two things that are not the shell's to say. The
 * remote-control name is only a verified pin when an explicit choice or a
 * never-captured row put one on the spawn — the default name a bare resume
 * hands itself was not chosen, so recording it would turn "nothing decided"
 * into a pin. And the memory cap: the bytes captured must be the ones the
 * launch carried, so an unflagged resume records a verified absence rather than
 * freezing whatever `H2A_NATIVE_SESSION_MEMORY_MAX` the launching shell held.
 *
 * A verified opt-out stays an opt-out, whatever the prior row said.
 */
export function resumeLaunchConfigCapture(input: Readonly<{
  /** The explicit `--remote-control [name]` / `--no-remote-control` choice. */
  choice: { on: true; name?: string } | { on: false } | undefined;
  /** The name the spawn really passed (undefined for a verified opt-out). */
  chosenName: string | undefined;
  /** The row's capture stamp BEFORE this resume: absence means never recorded. */
  priorCapturedAt: string | undefined;
}>): Readonly<{ remoteControlName?: string; optedOut?: boolean }> {
  if (input.choice?.on === false) return { optedOut: true };
  const name =
    input.choice?.on === true
      ? (input.choice.name ?? input.chosenName)
      : input.priorCapturedAt === undefined
        ? input.chosenName
        : undefined;
  return {
    ...(isRemoteControlName(name) ? { remoteControlName: name } : {}),
    optedOut: false,
  };
}

/**
 * The capture is best-effort — a launch that already started must not fail on
 * it — but never silent: a row that could not be updated is exactly the row a
 * later restart or restore will replay from the wrong state.
 */
export function resumeLaunchConfigCaptureFailure(
  slug: string,
  error: unknown,
  write: (chunk: string) => void = (chunk) => {
    process.stderr.write(chunk);
  },
): void {
  write(`[h2a] launch config not captured for ${slug}: ${(error as Error).message}\n`);
}

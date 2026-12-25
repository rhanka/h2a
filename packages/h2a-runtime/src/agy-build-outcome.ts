type Reason =
  | "agy-output-invalid" | "agy-output-incomplete" | "agy-tool-denied"
  | "agy-model-unverified" | "agy-provider-refused" | "agy-provider-quota";

type Diagnostics = Readonly<{ events: number; missing: number; exitZero: boolean }>;
export type AgyBuildOutcome =
  | { ok: true; verified: true; diagnostics: Diagnostics }
  | { ok: false; reason: Reason; diagnostics: Diagnostics };
export type TrustedServedIdentityV1 = Readonly<{ version: 1; model: string; effort: string }>;

/** RED exit-only baseline: trusts process exit code without inspecting the stream. */
export function consumeAgyBuildOutcome(
  _chunks: readonly Uint8Array[],
  exitCode: number | null,
  required: readonly string[],
  _proof?: TrustedServedIdentityV1 | undefined,
): AgyBuildOutcome {
  const exitZero = exitCode === 0;
  const diagnostics = { events: 0, missing: exitZero ? 0 : required.length, exitZero };
  return exitZero
    ? { ok: true, verified: true, diagnostics }
    : { ok: false, reason: "agy-output-incomplete", diagnostics };
}

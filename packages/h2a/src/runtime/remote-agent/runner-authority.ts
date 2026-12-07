/**
 * Runner authority at the native EFFECT boundary (BRIEF r4 §8, §10).
 *
 * The remote agent decides whether a frame is *interesting*; it does not decide
 * whether the workstation may perform the effect. The authoritative check runs
 * on the native side, in the same synchronous turn as the PTY dispatch, and it
 * fails closed by construction:
 *
 * - no wired implementation → `denyAllRunnerAuthority`, which denies everything;
 * - an implementation that throws → deny;
 * - an implementation that answers `undefined` → deny.
 *
 * The identity the check needs (generation, boot id, trunk id, share revision,
 * absolute deadline) is owned by the SHARED types lane B lands in
 * `authority-ids.ts`. This module deliberately does not define them: it only
 * fixes the question the workstation asks and the fail-closed default, so the
 * two lanes cannot drift into two competing authority models.
 */

/** Why the native effect was refused. `undefined` on an allow. */
export type RunnerAuthorityRefusal =
  | "no-runner-authority"
  | "runner-authority-denied"
  | "runner-authority-unavailable";

export type RunnerAuthorityDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: RunnerAuthorityRefusal };

/**
 * What an effect asks about: the exact session and operation it is about to
 * perform. `revision` is the share revision the frame named (BRIEF §5.6).
 */
export interface RunnerAuthorityRequest {
  readonly sid: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly shareRevision?: string;
  /** The native operation, for the operation-specific bounds of §8. */
  readonly operation: "term.in" | "term.resize" | "term.stop" | "acquire" | "observe";
  /** The controller epoch the frame names, if the operation needs one. */
  readonly epoch?: string;
  /** The lease deadline the frame carried, if the operation needs one. */
  readonly leaseExpiresAtMs?: number;
}

export type RunnerAuthorityCheck = (request: RunnerAuthorityRequest) => RunnerAuthorityDecision;

/**
 * The default: no runner authority is wired, so nothing is authorized. This is
 * the stub that stays in place until lane B's `up` supplies the real check.
 */
export const denyAllRunnerAuthority: RunnerAuthorityCheck = () => ({
  allowed: false,
  reason: "no-runner-authority"
});

/**
 * Run ONE check and normalize every abnormal outcome to a denial. A checker
 * that throws or answers nothing has not authorized anything.
 */
export function askRunnerAuthority(
  check: RunnerAuthorityCheck | undefined,
  request: RunnerAuthorityRequest
): RunnerAuthorityDecision {
  if (check === undefined) return { allowed: false, reason: "no-runner-authority" };
  try {
    const decision: RunnerAuthorityDecision | undefined = check(request);
    if (decision === undefined || decision === null) {
      return { allowed: false, reason: "runner-authority-unavailable" };
    }
    if (decision.allowed === true) return { allowed: true };
    return { allowed: false, reason: decision.reason ?? "runner-authority-denied" };
  } catch {
    return { allowed: false, reason: "runner-authority-unavailable" };
  }
}

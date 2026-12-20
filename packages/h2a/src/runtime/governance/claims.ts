import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { canonicalAddress, localStorePaths } from "../local-files/index.js";
import { safeRealpath } from "../onboarding-core.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Proof = import("@sentropic/h2a-runtime/provider-evidence").ProviderEvidence & { attemptId: string };
export type ProviderProof = (session: import("../../session.js").H2ASession) => Proof | undefined;
export interface ConductorClaimEvent {
  readonly providerEvidence?: Proof;
  readonly decisionId?: string; readonly sessionId?: string;
  readonly receiver?: string; readonly switchId?: string;
  readonly type: "claim" | "release";
  readonly workspaceId: string;
  readonly instance: string;
  /** ISO 8601 timestamp of the event. */
  readonly at: string;
  readonly gitCommonDir?: string;
}
export type ClaimFilterOptions = { readonly gitCommonDir?: string; readonly legacyClaimants?: ReadonlySet<string> };
export const normalizeGitCommonDir = (dir: unknown): string | undefined => typeof dir === "string" && isAbsolute(dir) ? (safeRealpath(dir) ?? resolve(dir)) : undefined;

/**
 * switchId prefix marking an operator dead-claim reconcile release
 * (reconcileDeadConductorClaim). Such a row carries receiver/switchId because
 * claimJournal requires them on v1 releases, but it is NOT a handover transfer
 * reservation: attended transfer ids are strict UUIDs (agent-switch validates
 * them), so no real transfer can collide with this prefix and the vacancy a
 * reconcile release proves dead stays claimable by a verified session.
 */
export const RECONCILE_SWITCH_PREFIX = "reconcile-";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function governanceDir(root: string): string {
  return join(localStorePaths(root).root, "governance");
}

function claimsFile(root: string): string {
  return join(governanceDir(root), "conductor-claims.jsonl");
}

// ---------------------------------------------------------------------------
// Store operations
// ---------------------------------------------------------------------------

export function appendConductorClaim(
  root: string,
  event: ConductorClaimEvent
): void {
  throw new Error("conductor-unverified-writer");
}

export function listConductorClaims(root: string): ConductorClaimEvent[] {
  return claimJournal(root).events;
}

export function claimJournal(root: string) {
  const file = claimsFile(root);
  const hash = createHash("sha256"), events: ConductorClaimEvent[] = [];
  const invalid = (): never => { throw new Error("claim-journal-reconciliation-required"); };
  if (lstatSync(governanceDir(root), { throwIfNoEntry: false })?.isSymbolicLink()) invalid();
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) invalid();
  const lines = info ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file)).split("\n") : [""];
  if (lines.pop() !== "") invalid();
  const ids = new Set<string>();
  const text = (v: unknown) => typeof v === "string" && !!v.trim() && v.trim() === v;
  for (const line of lines) {
    const row = JSON.parse(line), { type, workspaceId, instance, at, gitCommonDir, sessionId, decisionId, switchId, receiver } = row;
    if (JSON.stringify(row) !== line || !["claim", "release"].includes(type) || !text(workspaceId) || !text(instance) ||
        !text(at) || new Date(at).toISOString() !== at || (gitCommonDir !== undefined && !normalizeGitCommonDir(gitCommonDir))) invalid();
    const keys = ["type", "workspaceId", "instance", "at", "gitCommonDir"];
    if (row.version !== undefined) {
      if (row.version !== 1 || row.revision !== hash.copy().digest("hex") || !text(decisionId) || ids.has(decisionId) || !text(sessionId) ||
          !gitCommonDir || (type === "release" ? !text(receiver) || !text(switchId) : receiver !== undefined || (switchId !== undefined && !text(switchId)))) invalid();
      keys.push("version", "revision", "decisionId", "sessionId", "receiver", "switchId");
      const proof = row.providerEvidence;
      if (proof !== undefined) {
        const p = proof?.agentProcessIdentity;
        if (![proof?.attachmentId, proof?.attemptId, proof?.launchId, p?.machineId, p?.bootId, p?.pidNamespace, p?.nsNet].every(text) ||
            !Number.isSafeInteger(p.pid) || p.pid <= 0 || !Number.isSafeInteger(p.startTime) || p.startTime <= 0 ||
            proof.sessionClass !== "human" || proof.origin?.length !== 0 || !instance.startsWith(proof.host + ":")) invalid();
        keys.push("providerEvidence");
      }
      ids.add(decisionId);
    } else if (ids.size) invalid();
    if (Object.keys(row).some(k => !keys.includes(k))) invalid();
    hash.update(line + "\n");
    events.push(row);
  }
  return { file, events, revision: hash.digest("hex") };
}

/**
 * Fold the claim/release log to find active claimants for a workspace and its
 * legacy ids together. A release under any id cancels an older claim.
 *
 * A claimant is active when its latest event by `at` is a `claim`.
 *
 * Returns active claimants sorted by their claim `at` ASCENDING (earliest
 * claimant first — the tiebreaker for the conductor election).
 */
export function activeConductorClaims(root: string, workspaceId: string, legacyIds: readonly string[] = [], opts?: ClaimFilterOptions): Array<{ instance: string; at: string }> {
  return foldActiveClaims(listConductorClaims(root), workspaceId, legacyIds, opts);
}

/**
 * The same fold over an ALREADY READ log. Split out so a caller that owns the
 * store (the bridge) re-asserts against exactly the bytes it just read, without
 * a second read that a concurrent append could make disagree.
 */
export function foldActiveClaims(events: readonly ConductorClaimEvent[], workspaceId: string, legacyIds: readonly string[] = [], opts?: ClaimFilterOptions): Array<{ instance: string; at: string }> {
  // Compare workspace ids CANONICALLY so a claim stored raw still matches a
  // canonicalized lookup (conductorFor passes canonicalAddress(workspaceId)).
  const workspaceIds = new Set([workspaceId, ...legacyIds].map(canonicalAddress));
  const normCommon = normalizeGitCommonDir(opts?.gitCommonDir);
  if (opts?.gitCommonDir !== undefined && normCommon === undefined) return [];

  const latest = new Map<string, ConductorClaimEvent>();
  for (const ev of events) {
    if (!workspaceIds.has(canonicalAddress(ev.workspaceId))) continue;
    const instance = canonicalAddress(ev.instance);
    if (normCommon !== undefined) {
      const evDir = normalizeGitCommonDir(ev.gitCommonDir);
      if (!evDir) throw new Error("claim-clone-unknown");
      if (evDir !== normCommon) continue;
    }
    const prev = latest.get(instance);
    if (prev && (ev.at === prev.at || (ev.decisionId && ev.at < prev.at))) throw new Error("claim-order-ambiguous");
    if (!prev || ev.at >= prev.at) {
      latest.set(instance, ev);
    }
  }

  // Retain only instances whose latest event is a `claim`.
  const active: Array<{ instance: string; at: string }> = [];
  for (const { instance, type, at } of latest.values()) {
    if (type === "claim") {
      active.push({ instance, at });
    }
  }

  // Sort ascending by `at` so the earliest claimant is first.
  active.sort((a, b) => a.at.localeCompare(b.at));
  return active;
}

// ---------------------------------------------------------------------------
// Re-assertion (a claim is a standing claim only while its holder can be seen)
// ---------------------------------------------------------------------------

export const CLAIM_CONFLICT_CODE = "conductor_claim_held";

export interface ClaimReassertResult {
  readonly reasserted: boolean;
  /** Present when another LIVE session holds this workspace: never stolen. */
  readonly conflict?: { readonly code: typeof CLAIM_CONFLICT_CODE; readonly instance: string };
}

/**
 * Re-assert a claim this instance still holds, under two rules:
 *
 *  - a claim the log does not hold for this instance and workspace is not
 *    invented here (the caller decided to claim; this only repairs visibility);
 *  - a claim another LIVE session holds is never stolen: the caller gets a
 *    typed conflict and the log is left untouched.
 *
 * A claim is a STANDING claim: it survives the sweep of its holder's presence
 * row. The election folds claims over LIVE candidates only, so a swept holder
 * loses the role until it is visible again — no rival ever held it in between.
 * Re-appending the claim in that case would change nothing, so the repair
 * reports the standing claim instead of writing a duplicate event.
 *
 * `isLive` decides visibility (canonical instance → whether a live presence
 * exists in that workspace). The caller supplies it so the sweep detection and
 * the liveness rule stay in one place.
 */
export function reassertHeldConductorClaim(input: {
  readonly root: string;
  readonly workspaceId: string;
  readonly instance: string;
  readonly now?: () => string;
  readonly isLive: (canonicalInstance: string) => boolean;
  readonly append?: (event: ConductorClaimEvent) => void;
  /** Read the log from the caller's store instead of `root` (bridge-side). */
  readonly read?: () => readonly ConductorClaimEvent[];
}): ClaimReassertResult {
  const instance = canonicalAddress(input.instance);
  const events = input.read?.() ?? listConductorClaims(input.root);
  // A release is the only thing that takes a claim away: the fold keeps each
  // instance's LATEST event, so still holding one is "my latest event is a
  // claim", live or not.
  const latest = latestClaimEvent(events, input.workspaceId, instance);
  if (latest === undefined || latest.type !== "claim") return { reasserted: false };
  // The fold keeps only each instance's LATEST event, so it says who still holds
  // a claim — not who else a live session holds one for. Another live session
  // that claimed earlier and was folded out by our own claim still owns the
  // workspace until it releases, so the conflict is read from every claim that
  // ever landed, not from the survivor.
  const latestDir = normalizeGitCommonDir(latest.gitCommonDir);
  const claimants = new Set(events.filter((e) => e.type === "claim" && canonicalAddress(e.workspaceId) === canonicalAddress(input.workspaceId) && (latestDir === undefined || (normalizeGitCommonDir(e.gitCommonDir) ?? latestDir) === latestDir)).map((e) => canonicalAddress(e.instance)));
  const other = [...claimants].find((claimant) => claimant !== instance && input.isLive(claimant));
  if (other !== undefined) {
    return { reasserted: false, conflict: { code: CLAIM_CONFLICT_CODE, instance: other } };
  }
  return { reasserted: input.isLive(instance) };
}

/** This instance's LATEST event for the workspace, if any. */
function latestClaimEvent(
  events: readonly ConductorClaimEvent[],
  workspaceId: string,
  instance: string
): ConductorClaimEvent | undefined {
  const targetWorkspace = canonicalAddress(workspaceId);
  const target = canonicalAddress(instance);
  let latest: ConductorClaimEvent | undefined;
  for (const event of events) {
    if (canonicalAddress(event.workspaceId) !== targetWorkspace) continue;
    if (canonicalAddress(event.instance) !== target) continue;
    if (latest === undefined || event.at >= latest.at) latest = event;
  }
  return latest;
}

import { canonicalAddress, listPresence } from "../local-files/index.js";
import { hasLivePresenceOwner } from "../local-files/presence.js";
import { observeProcess } from "../handover/admission.js";
import { createLocalStore } from "../local-files/store.js";
import { legacyPathWorkspaceId } from "../identity/workspace-id.js";
import { readTrustMachineId, resolveLocalRepoBinding } from "../onboarding-core.js";
import { claimJournal, foldActiveClaims, normalizeGitCommonDir, type ConductorGrantAssurance } from "./claims.js";
import { resolveActiveOperatorGrant } from "./operator-seat-grant.js";
import type { H2ASession } from "../../session.js";

/** One live in-workspace agent. */
export interface ConductorCandidate {
  /** Perennial instance id (host:slug:uuid12). */
  readonly instance: string;
  /** Host (claude, codex, gemini, agy, remote, …). */
  readonly host?: string;
  /** Display name, if set on the session. */
  readonly name?: string;
  /**
   * Roles from the registry registration. Empty array if the instance has no
   * registration (unregistered presence).
   */
  readonly roles: string[];
  /** ISO timestamp when the session was opened. */
  readonly startedAt: string;
  /** ISO timestamp of the last heartbeat. */
  readonly heartbeatAt: string;
}

export interface ConductorResolution {
  readonly reason?: string;
  readonly revision?: string;
  readonly standing?: ReturnType<typeof foldActiveClaims>;
  /** The workspace id that was resolved (canonical form). */
  readonly workspaceId: string;
  readonly conductor: string | null;
  readonly claimedBy: string | null;
  /** Set to "operator-grant" when the seat is held via an operator grant rather than a verified claim. */
  readonly assurance?: ConductorGrantAssurance;
  /** false when the seat is held via an operator grant (no #1098 provider proof). */
  readonly providerVerified?: boolean;
  readonly grantId?: string;
  readonly grantedBy?: string;
  readonly expiresAt?: string;
  /**
   * All live sessions whose workspace.id matches (canonical-compared) the
   * requested workspaceId. The conductor (if any) is also in this list.
   */
  readonly candidates: ConductorCandidate[];
  /** true if at least one candidate is live (candidates.length > 0). */
  readonly live: boolean;
}

export interface ConductorForOptions {
  readonly workspacePath?: string;
  readonly root: string;
  readonly workspaceId: string;
  /** Optional: override the freshness expiry window in ms (default 90000). */
  readonly expiryMs?: number;
  /** Optional: reference instant for freshness (default Date.now()). */
  readonly now?: number;
  /** Optional: reader kernel boot id (forwarded to listPresence). */
  readonly bootId?: string | null | undefined;
  /** Optional: system boot time in ms epoch (forwarded to listPresence). */
  readonly bootTimeMs?: number | null | undefined;
  /** Optional: canonical `.git` common dir to isolate local clones sharing workspaceId. */
  readonly gitCommonDir?: string;
}

/** A candidate needs an owner that still exists: a stopped session whose dead
 * presence lingers inside its TTL must never keep the election (#936). Pid-less
 * legacy rows stay eligible, and an unreadable probe never kills one. */
function liveOwner(session: H2ASession, bootId: string | null | undefined, bootTimeMs: number | null | undefined): boolean {
  if (session.pid === undefined) return true;
  const epoch = { ...(bootId !== undefined ? { bootId } : {}), ...(bootTimeMs !== undefined ? { bootTimeMs } : {}) };
  const seen = observeProcess(session.pid).startTime;
  return hasLivePresenceOwner(session, epoch) && (seen === undefined || session.startTime === undefined || seen === session.startTime);
}

export function conductorFor(opts: ConductorForOptions): ConductorResolution {
  const { root, expiryMs, now, bootId, bootTimeMs } = opts;
  const targetId = canonicalAddress(opts.workspaceId);

  // Read live sessions
  const sessions = listPresence(root, {
    ...(expiryMs !== undefined ? { expiryMs } : {}),
    ...(now !== undefined ? { now } : {}),
    ...(bootId !== undefined ? { bootId } : {}),
    ...(bootTimeMs !== undefined ? { bootTimeMs } : {})
  });

  const empty = { workspaceId: targetId, conductor: null, claimedBy: null, candidates: [], live: false };
  const durable = /^ws:[a-f0-9]{64}$/.test(targetId);
  const local = sessions.filter(s => s.mirroredAt === undefined && s.workspace?.id && canonicalAddress(s.workspace.id) === targetId && liveOwner(s, bootId, bootTimeMs));
  const paths = new Set(local.map(s => s.workspace?.path));
  const requested = opts.workspacePath ?? (paths.size === 1 ? local[0].workspace?.path : undefined);
  const binding = durable && requested ? resolveLocalRepoBinding(requested, readTrustMachineId() ?? "") : undefined;
  const common = normalizeGitCommonDir(opts.gitCommonDir) ?? binding?.gitCommonDir;
  if (opts.gitCommonDir !== undefined && !normalizeGitCommonDir(opts.gitCommonDir)) return empty;
  if (durable && (!common || (opts.workspacePath && (!binding || binding.gitCommonDir !== common || binding.isLinkedWorktree || binding.workspaceId !== targetId || binding.targetReal !== binding.repoMainRoot))))
    return { ...empty, reason: "claim-clone-ambiguous" };
  const inWorkspace = common ? local.filter(s => {
    const path = s.workspace?.path, b = path === requested ? binding : path && resolveLocalRepoBinding(path, readTrustMachineId() ?? "");
    return b && !b.isLinkedWorktree && b.targetReal === b.repoMainRoot && b.workspaceId === targetId && b.gitCommonDir === common;
  }) : local;

  // Read registry lazily (only if there are candidates; avoids I/O on empty)
  // Build a map: canonical(instance) → roles[]
  const rolesMap = new Map<string, string[]>();
  if (inWorkspace.length > 0) {
    try {
      const store = createLocalStore({ root, initialize: false, allowVersionMismatch: true });
      for (const reg of store.listInstances()) {
        rolesMap.set(canonicalAddress(reg.id), reg.roles ?? []);
      }
    } catch {
      // If the store is unreadable, proceed with empty roles
    }
  }

  // Build candidates
  const candidates: ConductorCandidate[] = inWorkspace.map((s) => ({
    instance: s.instance,
    ...(s.host !== undefined ? { host: s.host } : {}),
    ...(s.name !== undefined ? { name: s.name } : {}),
    roles: rolesMap.get(canonicalAddress(s.instance)) ?? [],
    startedAt: s.startedAt,
    heartbeatAt: s.heartbeatAt
  }));

  const result = { ...empty, candidates, live: candidates.length > 0 };
  try {
    const { events, revision } = claimJournal(root);
    const aliases = binding && binding.gitCommonDir === common ? [binding.legacyWorkspaceId]
      : inWorkspace.flatMap(s => s.workspace?.path ? [legacyPathWorkspaceId(s.workspace.path)] : []);
    if (!opts.workspacePath && !opts.gitCommonDir && events.some(e => canonicalAddress(e.workspaceId) === targetId && normalizeGitCommonDir(e.gitCommonDir) !== common))
      return { ...result, reason: "claim-clone-ambiguous" };
    const standing = foldActiveClaims(events, targetId, aliases, { gitCommonDir: common });
    const claim = standing[0], snapshot = { ...result, standing, revision };
    if (standing.length > 1) return { ...snapshot, reason: "multiple-claims-reconciliation-required" };
    const grantEval = resolveActiveOperatorGrant({
      root, events, workspaceId: targetId, legacyIds: aliases, gitCommonDir: common,
      inWorkspace, now: now ?? Date.now()
    });
    if (grantEval.error) return { ...snapshot, reason: grantEval.error };
    if (claim && grantEval.grant) return { ...snapshot, reason: "multiple-claims-reconciliation-required" };
    if (!claim) {
      if (grantEval.grant) {
        return {
          ...snapshot,
          conductor: grantEval.grant.grantee.instance,
          claimedBy: null,
          assurance: "operator-grant",
          providerVerified: false,
          grantId: grantEval.grant.decisionId,
          grantedBy: grantEval.grant.grantor.instance,
          expiresAt: grantEval.grant.expiresAt
        };
      }
      return grantEval.bindingMismatch ? { ...snapshot, reason: "operator-grant-binding-mismatch" } : snapshot;
    }
    const matches = inWorkspace.filter(s => canonicalAddress(s.instance) === canonicalAddress(claim.instance));
    const event = events.find(e => e.at === claim.at && e.instance === claim.instance && normalizeGitCommonDir(e.gitCommonDir) === common && [targetId, ...aliases].includes(canonicalAddress(e.workspaceId)));
    if (matches.length !== 1 || (event?.sessionId && event.sessionId !== matches[0].sessionId)) return { ...snapshot, reason: "claim-dormant" };
    const holder = matches[0];
    if ((holder.providerTransport || event?.providerEvidence) && (holder.providerTransport !== "stdio" || !event?.providerEvidence ||
        JSON.stringify(holder.providerEvidence) !== JSON.stringify(event.providerEvidence)))
      return { ...snapshot, reason: "attachment-provider-unverified" };
    return { ...snapshot, conductor: claim.instance, claimedBy: claim.instance };
  } catch { return { ...result, reason: "claim-journal-reconciliation-required" }; }
}

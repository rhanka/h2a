import { observeProcess } from "../handover/admission.js";
import { listPresence } from "../local-files/index.js";
import { hasLivePresenceOwner } from "../local-files/presence.js";
import { createLocalStore } from "../local-files/store.js";
import { safeRealpath } from "../onboarding-core.js";
import { claimJournal, foldActiveClaims, isQualifiedLegacyClaim } from "./claims.js";
import { matchedGrantorMarkers } from "./operator-seat-grant.js";
import { proveClaimHolderDeath } from "./reconcile.js";
import {
  findStandingClaimEvent,
  matchesBindingId,
  resolveConductorGrantor,
  resolveSeatWorkspace,
  transferConductorSeat,
  type TransferConductorSeatResult
} from "./seat-conductor.js";

export interface RunConductorSeatRequest {
  readonly phase: "preflight" | "seat";
  readonly root: string;
  readonly profile: string;
  readonly cwd: string;
  readonly workspace?: string;
  readonly launchStartedAtMs?: number;
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export async function seatConductorForRun(input: RunConductorSeatRequest): Promise<TransferConductorSeatResult | undefined> {
  const env = input.env ?? process.env;
  const markers = matchedGrantorMarkers(env);
  if (markers.length > 0) {
    throw new Error(`trust-caller-subagent-forbidden: child or background sessions cannot use --conductor (${markers.join(", ")})`);
  }
  const canonical = safeRealpath(input.root);
  if (!canonical) throw new Error("claim-journal-unavailable");
  const binding = resolveSeatWorkspace({ root: canonical, workspace: input.workspace, workspacePath: input.cwd, env });
  const grantor = resolveConductorGrantor(canonical, createLocalStore({ root: canonical, initialize: false }), {
    grantorInstance: env.H2A_INSTANCE
  });
  if (input.phase === "preflight") {
    const journal = claimJournal(canonical);
    const standing = foldActiveClaims(journal.events, binding.workspaceId, [binding.legacyWorkspaceId], {
      gitCommonDir: binding.gitCommonDir, cutoffLineCount: journal.cutoff?.lineCount
    });
    for (const c of standing) {
      const { idx, ev } = findStandingClaimEvent(journal, binding, c);
      if (ev && isQualifiedLegacyClaim(ev, idx, journal.cutoff)) continue;
      const verdict = proveClaimHolderDeath(ev?.providerEvidence as { agentProcessIdentity?: Record<string, unknown> } | undefined);
      if (verdict === "alive") throw new Error(`conductor-claim-live: standing claim held by live ${c.instance}; stop or release it first`);
      if (verdict === "unknown") throw new Error(`conductor-claim-liveness-unknown: standing claim held by ${c.instance} cannot be proven dead`);
    }
    return undefined;
  }
  const waitMs = input.waitMs ?? 15_000;
  const deadline = Date.now() + waitMs;
  const pollMs = input.pollMs ?? 250;
  const startedFloor = (input.launchStartedAtMs ?? Date.now()) - 1_000;
  const hostPrefix = `${input.profile}:`;
  while (true) {
    const matches = listPresence(canonical, { sweep: false, now: Date.now() }).filter(s =>
      s.mirroredAt === undefined && s.state === "live" && s.workspace?.path && s.workspace.id &&
      safeRealpath(s.workspace.path) === binding.repoMainRoot && matchesBindingId(binding, s.workspace.id) &&
      (s.host === input.profile || s.instance.startsWith(hostPrefix)) &&
      Date.parse(s.startedAt) >= startedFloor &&
      (s.pid === undefined || (hasLivePresenceOwner(s) && (s.startTime === undefined || observeProcess(s.pid).startTime === s.startTime)))
    );
    if (matches.length === 1) {
      return transferConductorSeat({
        root: canonical, instance: matches[0]!.instance, sessionId: matches[0]!.sessionId,
        workspace: binding.repoMainRoot, grantor, env
      });
    }
    if (Date.now() >= deadline) {
      throw new Error(`conductor-seat-timeout: no new live ${input.profile} session appeared in ${binding.repoMainRoot} within ${waitMs}ms`);
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

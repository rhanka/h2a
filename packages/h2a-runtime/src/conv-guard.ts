/**
 * Single-writer guard per conversation (WP5).
 *
 * A claude/codex conversation is one append-only .jsonl — TWO CLIs resuming
 * the same convId at once interleave their appends and corrupt it (the user's
 * critical asset). Before `remote run -r <conv>` / `remote migrate forward
 * -r <conv>` start a new writer, convOwners() lists every LIVE writer already
 * holding that conversation:
 *
 *  (a) live local registry entries (registry.ts) with the same convId —
 *      another tmux session or a hook-enrolled plain-terminal CLI,
 *  (b) live remote sessions whose cliSessionId (reported by the session-agent)
 *      matches; a remote session WITHOUT a cliSessionId but running on the
 *      same workspacePath is flagged as a SUSPECT (warning, not refusal).
 *
 * guardConvWriters() is the shared wiring: prints the warnings/refusal and
 * tells the caller whether to proceed (--force overrides, loudly).
 */

import {
  isLive,
  loadRegistry,
  probeManagedRowLiveness,
  recordedAgentLiveness,
  type LivenessOpts,
  type RegistryEntry,
} from "./registry.js";
import { managedSessionCandidates } from "./tmux.js";

export type ConvOwnerWhere = "local-tmux" | "local" | "remote";

export type ConvOwner = {
  where: ConvOwnerWhere;
  /** Short handle: tmux slug, registry label, or remote session id/name. */
  label: string;
  /** Human sentence: what holds the conversation and how to release it. */
  detail: string;
  /** true = cwd-only heuristic (no cliSessionId) — warn, do not refuse. */
  suspect?: boolean;
};

/** The subset of listRemoteSessions() rows the guard needs. */
export type RemoteSessionLite = {
  id: string;
  displayName?: string;
  cliSessionId?: string;
  workspacePath?: string;
};

export type ConvOwnersOpts = LivenessOpts & {
  /** Registry file override (tests). */
  registryPath?: string;
  /** Registry entry id to ignore (the entry the caller is creating/reviving). */
  excludeId?: string;
  /** Live remote sessions, already fetched by the caller (omit = no remote check). */
  remoteSessions?: ReadonlyArray<RemoteSessionLite>;
  /** Local project path — enables the workspacePath "suspect" heuristic. */
  cwd?: string;
};

function ownerFromEntry(e: RegistryEntry, verifiedNative = false): ConvOwner {
  if (e.kind === "local-tmux") {
    const slug = e.label ?? e.id;
    const candidates = managedSessionCandidates(e.id);
    const session = e.tmuxSession ?? candidates.join(" or ");
    const stop = e.tmuxSession
      ? `h2a stop ${e.tmuxSession}`
      : candidates.map((name) => `h2a stop ${name}`).join(" or ");
    return {
      where: "local-tmux",
      label: slug,
      detail: `local tmux session ${session} (${e.tool}, cwd ${e.cwd}) — stop it first: ${stop}`,
    };
  }
  const nativeTag = e.kind === "local-native" ? ` native session ${e.tmuxSession ?? e.id}` : "";
  return {
    where: "local",
    label: e.label ?? e.id.slice(0, 12),
    detail: `local ${e.tool} process${e.pid !== undefined ? ` (pid ${e.pid})` : ""} in ${e.cwd}${nativeTag} — exit that CLI first`,
    // A no-pid hook entry is UNVERIFIABLE (no process to probe): a crash leaves
    // it "live" forever. Demote it to a SUSPECT (warn) so it never hard-blocks
    // a relaunch; only verifiable writers (live tmux / a PROVEN native agent
    // pid / a live plain-terminal pid / remote) refuse.
    ...((e.kind === "local-native" ? !verifiedNative : e.pid === undefined) ? { suspect: true } : {}),
  };
}

/**
 * Every live writer currently holding convId. Entries with suspect=true are
 * heuristic matches (same workspacePath, no cliSessionId) — warning-grade only.
 *
 * Returns "unknown" when the registry cannot be READ (F2): this guard exists
 * to PROVE the absence of a live writer, and an unreadable registry proves
 * nothing — degrading to an empty owner list would read as permission to
 * start a second writer. The caller (guardConvWriters) refuses on it.
 */
export function convOwners(
  convId: string,
  opts: ConvOwnersOpts = {},
): ConvOwner[] | "unknown" {
  const owners: ConvOwner[] = [];
  const read = opts.registryPath
    ? loadRegistry(opts.registryPath)
    : loadRegistry();
  if (read.state === "unknown") return "unknown";
  // B1 — a per-row UNREADABLE twin of the SAME conversation (sol-2, same
  // logic as resolveManagedHost's A2 per-identity poison check): a row that
  // fails `isRegistryEntry` is filtered OUT of `entries` entirely — this
  // guard used to consult only `entries`, so an unreadable row COULD be a
  // second live writer on this exact convId and it would read as absence,
  // letting `run --resume`/`migrate forward -r` start a SECOND writer on a
  // conversation a live-but-unprovable session already holds. A hit poisons
  // the resolution for THIS convId only — every OTHER conversation in the
  // same registry stays fully resolvable (never a global unknown).
  if (read.unreadable.some((row) => row.convId === convId)) return "unknown";
  for (const e of read.entries) {
    if (e.convId !== convId) continue;
    if (opts.excludeId !== undefined && e.id === opts.excludeId) continue;
    // kind "remote" registry entries can be stale (the registry cannot probe
    // the cluster) — opts.remoteSessions, fetched live, is authoritative.
    if (e.kind === "remote") continue;
    // Liveness can launch a synchronous native probe. Unrelated conversations
    // and the caller's own row cannot conflict, regardless of their liveness.
    if (e.kind === "local-native") {
      const probe = opts.nativeSessionLiveness;
      const verdict = probeManagedRowLiveness(e, {
        ...(opts.pidAlive ? { pidAlive: opts.pidAlive } : {}),
        ...(opts.processStartTime ? { processStartTime: opts.processStartTime } : {}),
        ...(opts.bootId !== undefined ? { bootId: opts.bootId } : {}),
        // Absent injection keeps the real host probe (registry default).
        ...(probe ? {
          native: (name) => {
            const alive = probe(name);
            return alive === true ? "live" : alive === false ? "dead" : "unknown";
          },
        } : {}),
      });
      // A native row is a live writer only when it can be PROVEN one: its
      // agent pid alive and identical (start-time + boot), or — for a row
      // that records no pid at all — its pty host alive. "unknown" (an
      // unreadable start-time, a failed probe) and a pid-without-anchor row
      // are SUSPECTS: they warn, they never refuse a relaunch.
      if (verdict === "dead") continue;
      // Only an AGENT-pid verdict proves a writer: a pty host that merely
      // outlived its agent (an empty shell) is exactly the B3 false positive,
      // so a host-probe "live" is a SUSPECT that warns instead of refusing.
      // `proven` therefore asks `recordedAgentLiveness` DIRECTLY, not
      // `probeManagedRowLiveness`: the latter answers "live" for the host
      // FALLBACK too, and a row with a pid but no readable process identity
      // (a legacy row, an unreadable /proc entry) would then be stamped
      // `proven` on the strength of an empty shell.
      const proven = recordedAgentLiveness(e, opts) === true;
      owners.push(ownerFromEntry(e, proven));
    } else if (isLive(e, opts)) {
      owners.push(ownerFromEntry(e));
    }
  }
  for (const s of opts.remoteSessions ?? []) {
    if (s.cliSessionId === convId) {
      owners.push({
        where: "remote",
        label: s.displayName ?? s.id,
        detail: `remote session ${s.id}${s.workspacePath ? ` (${s.workspacePath})` : ""} is on this conversation — stop it first: h2a stop ${s.id}`,
      });
    } else if (
      s.cliSessionId === undefined &&
      opts.cwd !== undefined &&
      s.workspacePath === opts.cwd
    ) {
      owners.push({
        where: "remote",
        label: s.displayName ?? s.id,
        detail: `remote session ${s.id} runs on the same path (${s.workspacePath}) and MAY hold this conversation (no cliSessionId reported yet)`,
        suspect: true,
      });
    }
  }
  return owners;
}

/** Multi-line refusal message for hard (non-suspect) conflicts. */
export function formatConvConflict(
  convId: string,
  owners: ReadonlyArray<ConvOwner>,
): string {
  const lines = owners.map((o) => `  - [${o.where}] ${o.label}: ${o.detail}`);
  return (
    `[h2a] conversation ${convId} already has a live writer:\n` +
    `${lines.join("\n")}\n` +
    `[h2a] two CLIs appending to the same conversation .jsonl corrupt it — ` +
    `stop the other writer first, or pass --force to take over anyway.\n`
  );
}

export type GuardConvWritersArgs = LivenessOpts & {
  convId: string;
  /** Local project path (suspect heuristic for remote sessions). */
  cwd: string;
  /** Registry entry id to ignore (the entry the caller is creating/reviving). */
  excludeId?: string;
  /** Override the refusal (still warns). */
  force?: boolean;
  /**
   * Best-effort fetch of live remote sessions; a throw (no remote configured,
   * tunnel down) silently degrades the guard to local-registry-only.
   */
  fetchRemoteSessions?: () => Promise<ReadonlyArray<RemoteSessionLite>>;
  /** Registry file override (tests). */
  registryPath?: string;
};

/**
 * Shared wiring for `remote run -r` / `remote migrate forward -r`. Prints
 * warnings (suspects, --force override) and the refusal itself; returns
 * true when the caller may start the new writer.
 */
export async function guardConvWriters(
  args: GuardConvWritersArgs,
): Promise<boolean> {
  let remoteSessions: ReadonlyArray<RemoteSessionLite> | undefined;
  if (args.fetchRemoteSessions) {
    try {
      remoteSessions = await args.fetchRemoteSessions();
    } catch {
      // remote unreachable — degrade to the local registry (best-effort)
    }
  }
  const owners = convOwners(args.convId, {
    cwd: args.cwd,
    ...(args.excludeId !== undefined ? { excludeId: args.excludeId } : {}),
    // The liveness probes flow through convOwners (single source of truth);
    // what matters here is that a HOST-only verdict is never a hard refusal.
    ...(remoteSessions !== undefined ? { remoteSessions } : {}),
    ...(args.registryPath ? { registryPath: args.registryPath } : {}),
    ...(args.tmuxHasSession ? { tmuxHasSession: args.tmuxHasSession } : {}),
    ...(args.pidAlive ? { pidAlive: args.pidAlive } : {}),
    ...(args.bootTimeMs !== undefined ? { bootTimeMs: args.bootTimeMs } : {}),
    ...(args.processCmdline ? { processCmdline: args.processCmdline } : {}),
    ...(args.processStartTime ? { processStartTime: args.processStartTime } : {}),
    ...(args.bootId !== undefined ? { bootId: args.bootId } : {}),
    ...(args.nativeSessionLiveness ? { nativeSessionLiveness: args.nativeSessionLiveness } : {}),
  });
  if (owners === "unknown") {
    // The registry could not be read: the guard cannot PROVE the absence of
    // a live writer, and an unknown must never become permission (F2).
    if (args.force) {
      process.stderr.write(
        `[h2a] warning: --force — starting a writer on conversation ${args.convId} although the local registry is unreadable (existing writers cannot be ruled out).\n`,
      );
      return true;
    }
    process.stderr.write(
      `[h2a] conversation ${args.convId}: the local registry is unreadable — cannot prove there is no live writer; refusing to start a new one (fail closed; --force overrides).\n`,
    );
    return false;
  }
  const hard = owners.filter((o) => !o.suspect);
  for (const s of owners.filter((o) => o.suspect)) {
    process.stderr.write(
      `[h2a] warning: ${s.detail} — make sure it is not resuming conversation ${args.convId}.\n`,
    );
  }
  if (hard.length === 0) return true;
  if (args.force) {
    process.stderr.write(
      `[h2a] warning: --force — taking over conversation ${args.convId} despite ${hard.length} live writer(s); concurrent writes WILL corrupt the .jsonl.\n`,
    );
    return true;
  }
  process.stderr.write(formatConvConflict(args.convId, hard));
  return false;
}

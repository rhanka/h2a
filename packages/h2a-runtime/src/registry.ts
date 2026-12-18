import { tmuxSocketEnv } from "./scoped-temp.mjs";
/**
 * Live-session registry — the source of truth for `remote ls` / `remote
 * restore`, so they stop GUESSING sessions from filesystem mtimes.
 *
 * Entries land here from:
 *  - `remote run`        (source "run"  — local tmux sessions),
 *  - Claude Code hooks   (source "hook" — `remote enroll --hook claude-*`),
 *  - the restore scanner (source "scan" — legacy fallback),
 *  - the control-plane   (source "remote" — reconciled by the caller).
 *
 * The file is `<configDir>/registry.json`, written atomically (tmp + rename).
 * Every function takes an optional explicit path so tests never touch the real
 * config dir (default path honors REMOTE_CLI_CONFIG_HOME like config.ts).
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";

import { dirname, join } from "node:path";

import { getLayoutConfig, resolveConfigPath } from "./config.js";
import { recordLane, type LaneEvent } from "./lane-journal.js";
import { isRemoteControlName, readLaunchConfig } from "./launch-config-capture.js";
import { guardTestStateMove, guardTestStateWrite } from "./test-state-guard.js";
import {
  acquireFileLock,
  acquireFileLockAsync,
  releaseFileLock,
  tryAcquireFileLock,
} from "./file-lock.js";
import {
  localSessionName,
  managedSessionCandidates,
  parseManagedSessionName,
  listLocalSessions,
  tmuxAvailable,
  type LocalSession,
} from "./tmux.js";
import type { SessionClass } from "./session-class.js";
import { nativeSessionLiveness } from "./native-host.js";
import {
  isWellFormedBootId,
  readBootId,
  readBootTimeMs,
  readMachineId,
  readPidNamespaceId,
  readProcessStartTime,
  recordedUnderAnotherBoot,
  rowRecordedUnderAnotherBoot,
  type DurableProcFrame,
} from "./proc-identity.js";

export type RegistryTool = "claude" | "codex" | "agy" | "muse" | "vibe";
export type RegistryKind = "local-tmux" | "local-native" | "local" | "remote";

/** Managed local interactive session hosted by tmux OR the native PTY host. */
export function isManagedLocalKind(kind: RegistryKind): kind is "local-tmux" | "local-native" {
  return kind === "local-tmux" || kind === "local-native";
}
export type RegistrySource = "run" | "hook" | "scan" | "remote";

/**
 * Delegated-job extension (P1 of cross-type agent delegation). A job IS a
 * RegistryEntry with `role: "job"` — same atomic-write, same liveness guards,
 * same `listLive`. These fields are OPTIONAL so every existing entry stays a
 * valid RegistryEntry (back-compat).
 */
export type RegistryRole = "job";
export type JobState = "pending" | "running" | "throttled" | "done" | "failed";
/**
 * Durable restore eligibility. Every newly-enrolled entry MUST carry one:
 * restore accepts only `human`; `background` is retained but never eligible.
 * Legacy rows may lack it and deliberately fail closed at restore time.
 */
export type RegistrySessionClass = SessionClass;
/** Provenance admitted to the owner-scoped status projection. */
export type DelegationOrigin = "mcp:h2a_run" | "cli:h2a-delegate";

/**
 * Rate-limit ("throttled") bookkeeping for a HEADLESS LOCAL job whose agent CLI
 * hit a TRANSIENT provider rate-limit (reliability slice 1). A throttled job
 * KEEPS its concurrency slot (the limit is account-wide; admitting a replacement
 * just burns the same quota) and is auto-resumed by the conductor on
 * `nextRetryAt` with exponential backoff, up to a hard attempt cap. All fields
 * are written under `withRegistryLock`; the whole object is optional so every
 * existing entry stays a valid RegistryEntry (back-compat).
 */
export type ThrottleInfo = {
  /** How many times this job has entered `throttled` (drives the backoff). */
  attempts: number;
  /** ISO ts of the FIRST throttle (for age / history windows). */
  firstAt: string;
  /** ISO ts the conductor may resume the job at (now + jitteredDelay(attempts)). */
  nextRetryAt: string;
  /** The signature tag that classified the last throttle (e.g. claude:rate-limited). */
  lastSignature?: string;
};

export type RegistryEntry = {
  /** Stable key: claude session uuid / codex rollout id / remoteId / tmux slug. */
  id: string;
  tool: RegistryTool;
  kind: RegistryKind;
  cwd: string;
  label?: string;
  /** Conversation id usable with the CLI's --resume. */
  convId?: string;
  /** Control-plane session id (kind "remote"). */
  remoteId?: string;
  /** Full tmux session name (kind "local-tmux"), e.g. `h2a-surch`. */
  tmuxSession?: string;
  /** Local process id (kind "local"); liveness = process.kill(pid, 0). On a
   * kind "local-native" row this is the AGENT's pid — the pty host's pid says
   * nothing about whether anything is still writing the conversation (a host
   * that survived its agent keeps an empty shell alive). */
  pid?: number;
  /**
   * The recorded `pid`'s OWN start-time (`/proc/<pid>/stat` field 22) and the
   * kernel boot id it was read under — the pid-recycling proof for an agent
   * pid, written next to it by whoever records it. Absent on rows that carry
   * no pid and on legacy rows; such a row's pid alone is never trusted.
   */
  pidStartTime?: number;
  pidBootId?: string;
  /**
   * Process-group id of a native-terminal PTY session (see
   * native-terminal/host.ts's `persistNativeTerminalPgid`). Persisted at
   * session CREATION time so a host that never knew the session (e.g. a fresh
   * host started after the owning host was killed) can still reap the whole
   * process tree from this durable record — "known at creation" must survive
   * to "known at kill time", which only a durable store (not host memory)
   * can guarantee.
   */
  pgid?: number;
  /**
   * The process-GROUP-LEADER's own start-time (Linux `/proc/<pgid>/stat`
   * field 22), captured at the SAME moment as `pgid` above (leader pid ==
   * pgid — see `PtyHandle.pgid`'s doc comment in pty.ts). This is the
   * pid-recycling-proof discriminant for the GROUP itself, exactly as
   * `ownerHostStartTime` is for the HOST: a reaper must re-read this pid's
   * CURRENT start-time immediately before `kill(-pgid, sig)` and compare —
   * a match proves the group is still the one this row was written for; a
   * mismatch means the OS recycled `pgid` to an unrelated group since this
   * row was written. See `#killGroupAndConfirmDead` in native-terminal/host.ts,
   * the sole consumer.
   */
  pgidLeaderStartTime?: number;
  /**
   * A random per-session token, generated at PTY-creation time and injected
   * into the spawned tree's OWN environment (`H2A_SESSION_TOKEN`, inherited
   * by every descendant), persisted on the SAME durable write as `pgid`/
   * `pgidLeaderStartTime`. The GROUP-MEMBERSHIP anchor for the case
   * `pgidLeaderStartTime` cannot cover: the leader (pid==pgid) is gone but
   * the group is still alive (the ORDINARY orphan — a shell that exits
   * normally leaving a backgrounded descendant), so there is no leader left
   * to re-read a start-time from at all. A surviving group member whose own
   * `/proc/<pid>/environ` still carries this exact token is POSITIVE proof
   * of membership in THIS row's group, independent of any leader. See
   * `#verifyGroupLeaderIdentity` in native-terminal/host.ts, the sole
   * consumer, for the full decision order and its declared limits
   * (same-uid-only environ reads; non-adversarial by design).
   */
  pgidGroupToken?: string;
  /**
   * The FRAME every pid and start-time on this row was taken in: the writer's
   * pid-namespace inode (`/proc/self/ns/pid`) and the kernel boot id. Written
   * automatically by `persistNativeTerminalPgid` — no writer can forget them —
   * and re-checked by `#verifyGroupLeaderIdentity` in native-terminal/host.ts,
   * which refuses to derive ANY pid-based proof from a row whose frame does not
   * match the reader's: across a namespace boundary or a reboot, the same pid
   * number names a different process and start-times are measured from a
   * different epoch. In particular the `"recycled"` proof ("this pgid is held by
   * an unrelated live leader, so the original group is gone") is granted only
   * when both match; a row that carries neither (written before this anchor
   * existed) never gets that proof. See proc-identity.ts for the full rationale.
   */
  pgidPidNamespace?: string;
  pgidBootId?: string;
  /**
   * The writer's machine id (machine-id(5)), part of the same frame. The two
   * fields above cannot tell "a previous boot of this machine" from "another
   * machine sharing this registry": the init pid namespace has the same inode
   * on every kernel. So the `"stale-boot"` proof ("a reboot ended every process
   * this row describes") is granted only when this is known and equal on both
   * sides; a row without it never gets that proof. See proc-identity.ts.
   */
  pgidMachineId?: string;
  /**
   * Owning host attribution for a native-terminal-pty row (see `pgid` above).
   * `ownerHostPid` is the pid of the host process that created this PTY and
   * durably persisted its pgid; `ownerHostStartTime` is that host's own
   * process start-time (Linux `/proc/<pid>/stat` field 22, clock ticks since
   * boot) at the moment of persistence — the discriminant that survives pid
   * recycling. A reaper must prove the HOST is dead (pid gone, or a live pid
   * whose start-time no longer matches — i.e. reused) before touching this
   * row's pgid; a merely-unreachable-but-alive host (e.g. overloaded, a
   * paused process) is NOT proof of death and must never be reaped. See
   * `reconcileDeadHostOrphans` in native-terminal/host.ts, the sole consumer.
   */
  ownerHostPid?: number;
  ownerHostStartTime?: number;
  /**
   * The native-terminal SOCKET the owning host was serving when it wrote this
   * row — the attribution that makes a containment decision SCOPED. A
   * supervisor that refuses to publish a replacement host while one of its
   * socket's proven-dead owners is still unconfirmed (see
   * `NativeTerminalHostSupervisor`) must be able to tell "a row belonging to
   * the socket I am taking over" from "a row belonging to some other socket's
   * host in the same durable store" — otherwise one unreapable group would
   * block every unrelated native terminal too. Absent on legacy rows (written
   * before this attribution existed): those stay on the pre-existing
   * best-effort path rather than manufacture a socket verdict from missing
   * data, the same asymmetry `ownerHostStartTime` and `pgidLeaderStartTime`
   * already apply one level down.
   */
  ownerHostSocketPath?: string;
  enrolledAt: string;
  lastSeenAt: string;
  endedAt?: string;
  source: RegistrySource;
  /** Required on every new enrollment; absent only on legacy rows (fail closed). */
  sessionClass?: RegistrySessionClass;
  /**
   * Durable delegation provenance.  A background session alone is deliberately
   * not treated as delegated work: it must say which trusted launch surface
   * created it and which owner session requested it.
   */
  delegationOrigin?: DelegationOrigin;
  /** Exact h2a identity of the delegating MCP sidecar or delegate callback. */
  delegatorInstance?: string;
  /** Exact tmux session that hosted the delegator when the launch was made. */
  delegatorTmuxSession?: string;
  /** "job" marks a delegated agent (see `delegate.ts`); absent = a session. */
  role?: RegistryRole;
  /** Lifecycle of a delegated job (role "job" only). */
  jobState?: JobState;
  /** Parent job/session id that delegated this job. */
  parent?: string;
  /** The task the delegated agent was primed with. */
  task?: string;
  /** h2a instance to address the `job.done` callback to (P3); the delegating
   * parent/master. Absent = no callback recipient (best-effort, no-op). */
  callbackTo?: string;
  /**
   * P4 — queued-launch spec. A job over the concurrency cap is enrolled
   * `pending` WITHOUT being launched; the conductor launches it later. These
   * fields carry everything `startJob` needs to launch it from the queue (they
   * are also set on an immediately-launched job, harmlessly). All optional so
   * every existing entry stays a valid RegistryEntry (back-compat).
   */
  /** Run the job in a Pod (the remote control-plane URL), else a local tmux session. */
  remoteTarget?: string;
  /** Run-once-exit headless mode (claude -p / codex exec). */
  headless?: boolean;
  /** The cwd the delegate was invoked from (origin for the per-job worktree/logs). */
  originCwd?: string;
  jobScratchpad?: string;
  /** Explicit `--cwd` override (local; used as-is, no worktree). */
  explicitCwd?: string;
  /** Remaining spawn-depth budget this job may spend if it re-delegates (P4 depth clamp). */
  depthBudget?: number;
  /** Track workpackage id to mirror this job under (`track item new --parent`). */
  trackWp?: string;
  /** Rate-limit backoff/resume bookkeeping (HEADLESS LOCAL only; reliability slice 1). */
  throttle?: ThrottleInfo;
  /** Model override passed to the CLI binary (--model for claude, -m for codex). */
  model?: string;
  /** Effort/reasoning override (claude --effort; codex model_reasoning_effort). */
  effort?: string;
  /**
   * Pinned llm-mesh gateway choice, captured at launch from an EXPLICIT
   * --gw/--no-gw. Re-emitted verbatim by `remote restore` so each instance
   * keeps its own gateway posture instead of falling back to the global
   * default. Absent = launched in "auto" mode (follows the default).
   */
  gatewayMode?: "gateway" | "direct";
  /**
   * Provenance of the gateway pin: "explicit" when the pin came from an
   * explicit operator choice. Legacy rows have no provenance and must not
   * authorize a gateway on their own (they resolve to direct).
   */
  gatewayProvenance?: "explicit";
  /**
   * Pinned Claude `--bare` choice, captured at launch. `--bare` strips Claude's
   * native tool surface (see `resolveClaudeBare`); it is re-emitted verbatim by
   * resume and `remote restore` so a restored session keeps the posture it was
   * launched with instead of re-deriving it (which would otherwise flip a
   * no-bare session to bare, or vice-versa). Absent = no pinned choice.
   */
  bare?: boolean;
  /**
   * Durable restore pin: local-tmux/run/human rows with UUID convId and no
   * endedAt are retained by prune across long offline windows.
   */
  restorePinned?: boolean;
  /**
   * Owner-managed restore policy: `"manual"` after an explicit `h2a stop`,
   * respected by `restore` and pane clicks (even on P0) until an explicit
   * human named resume clears it back to `"auto"` (`ARCH.md §1 L3.1`).
   */
  restorePolicy?: "auto" | "manual";
  /** Timestamp when `restorePolicy` was last updated. */
  restorePolicyUpdatedAt?: string;
  /** Monotone revision incremented on every stop/resume policy transition (`ARCH.md §1 L3.1`). */
  restorePolicyRevision?: number;
  /** Durable versioned stop intent and external effect state (`ARCH.md §1 L3.1`). */
  stopIntent?: OwnerStopIntent;
  /**
   * Boot id (`/proc/sys/kernel/random/boot_id`) of the writer of this row's
   * last observation — the epoch its `pid` and `lastSeenAt` belong to. A row
   * naming another boot describes a process that ended at the reboot, whatever
   * its pid now resolves to; see `isLive` and `isEntryStoppedByOwner`. Stamped
   * by the writers that observe a live process (`enrollFromRun`, touch/refresh
   * paths); absent on legacy rows, where the older rules keep their force.
   */
  bootId?: string;
  /**
   * TRI-STATE launch-configuration capture (`launch-config-capture.ts`).
   * `launchConfigCapturedAt === undefined` = no capture record exists
   * (`unknown-legacy`), `null` = a managed launch recorded its argv/env and
   * the value was NOT there (`verified-absent`), a value = `verified-present`.
   * An absent field is NEVER verified absence: a legacy row must not silently
   * lose the name or the cap it was really launched with.
   */
  remoteControlName?: string | null;
  /** Explicit `H2A_NATIVE_SESSION_MEMORY_MAX` override, captured verbatim. */
  memoryMaxBytes?: number | null;
  /** ISO capture stamp; its presence is what makes the two fields a verdict. */
  launchConfigCapturedAt?: string;
};

export type RegistryRestorePolicy = "auto" | "manual";

export type OwnerStopEffectState =
  | "pending"
  | "effect.succeeded"
  | "effect.failed"
  | "effect.unknown"
  | "effect.reconciled";

export type OwnerStopIntent = {
  opId: string;
  revision: number;
  state: OwnerStopEffectState;
  requestedAt: string;
  updatedAt: string;
  convId?: string;
  reason?: string;
  detail?: string;
  nativeStop?: NativeOwnerStopEvidence;
};

type NativeOwnerStopLaunch = Pick<RegistryEntry,
  "tool" | "cwd" | "gatewayMode" | "gatewayProvenance" | "bare" |
  "launchConfigCapturedAt" | "remoteControlName" | "memoryMaxBytes"
>;

type NativeOwnerStopEvidence = {
  managedName: string;
  generation: string;
  incarnation: string;
  verifiedConvId?: string;
  launch?: NativeOwnerStopLaunch;
};

export type EnrollInput = {
  /** A fresh run reusing an id must discard that id's old conversation consent. */
  freshConversation?: boolean;
  id: string;
  tool: RegistryTool;
  kind: RegistryKind;
  cwd: string;
  source: RegistrySource;
  /** Required so every new durable record is restore-classified at creation. */
  sessionClass: RegistrySessionClass;
  delegationOrigin?: DelegationOrigin;
  delegatorInstance?: string;
  delegatorTmuxSession?: string;
  label?: string;
  convId?: string;
  remoteId?: string;
  tmuxSession?: string;
  pid?: number;
  role?: RegistryRole;
  jobState?: JobState;
  parent?: string;
  task?: string;
  callbackTo?: string;
  remoteTarget?: string;
  headless?: boolean;
  originCwd?: string;
  jobScratchpad?: string;
  explicitCwd?: string;
  depthBudget?: number;
  trackWp?: string;
  throttle?: ThrottleInfo;
  model?: string;
  effort?: string;
  gatewayMode?: "gateway" | "direct";
  /** Provenance of the gateway pin ("explicit" only; legacy rows omit it). */
  gatewayProvenance?: "explicit";
  /** Pinned Claude `--bare` choice (see RegistryEntry.bare). */
  bare?: boolean;
  /** Explicit override for restore pinning (internal only). */
  restorePinned?: boolean;
  /** Owner-managed restore policy (`"manual"` blocks auto-restore). */
  restorePolicy?: RegistryRestorePolicy;
  /** Timestamp when `restorePolicy` was updated. */
  restorePolicyUpdatedAt?: string;
  /** Monotone policy revision (internal). */
  restorePolicyRevision?: number;
  /** Durable versioned stop intent (internal). */
  stopIntent?: OwnerStopIntent;
};

/** Injectable liveness probes (tests stay deterministic, no tmux/pid needed). */
export type LivenessOpts = {
  tmuxHasSession?: (name: string) => boolean;
  /**
   * Injectable native-PTY-host session probe (kind:"local-native"). 3-state
   * (F2): "unknown" is a PROBE FAILURE, never proof of death — isLive treats
   * it as possibly-live so an unprovable session is never pruned/hidden.
   */
  nativeSessionLiveness?: (name: string) => true | false | "unknown";
  pidAlive?: (pid: number) => boolean;
  /** System boot time (ms epoch). A `kind:"local"` entry last seen before this
   * is dead — its process died in the reboot, so its PID must not be trusted
   * (PID reuse would falsely resurrect it). Injectable for tests. */
  bootTimeMs?: number;
  /**
   * Kernel boot id the READER runs under. A row recording another boot id was
   * written by a process that cannot be running now: it is dead, whatever its
   * pid or its native session name resolves to (both may have been recycled or
   * re-used after the reboot). Undefined leaves the older proofs in force.
   */
  bootId?: string;
  /** cmdline of a pid (to detect PID reuse after a crash). Injectable for tests. */
  processCmdline?: (pid: number) => string | undefined;
  /** Linux start-time (clock ticks since boot) of a pid — the pid-recycling
   * discriminant re-read before trusting a recorded agent pid. */
  processStartTime?: (pid: number) => number | undefined;
};

/** System boot time in ms epoch (now minus uptime). */
function defaultBootTimeMs(): number | undefined {
  return readBootTimeMs();
}

/**
 * True when the entry records a boot id that is not the reader's: the row was
 * written by a process that cannot be running now. Both sides must be known —
 * an unknown reader boot id or an entry without one (legacy rows) leaves the
 * older proofs in force rather than guessing death.
 *
 * Which stamp decides, in order (`rowRecordedUnderAnotherBoot`):
 *  - the row's OWN `bootId`, written by every refresh that observed a live
 *    process. A row stamped with THIS boot is alive now, whatever its PTY
 *    frame says: `touchEntry`/`enrollFromRun` refresh the row without
 *    rewriting `pgidBootId`, which `persistNativeTerminalPgid` writes once at
 *    PTY creation. `OR`ing the two would declare such a row dead.
 *  - `pgidBootId` when the row has no stamp of its own (legacy rows, and the
 *    synthetic `native-terminal-pty:*` rows that only carry the frame).
 *  - a MIRRORED row (`mirroredAt`) is never judged: its stamps are the
 *    origin's epoch and its pid is remote.
 */
function writtenByAnotherBoot(
  e: Pick<RegistryEntry, "pgidBootId" | "bootId">,
  currentBootId: string | undefined,
): boolean {
  return rowRecordedUnderAnotherBoot(e, currentBootId);
}

type RegistryOpts = LivenessOpts & { path?: string };

export function resolveRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(resolveConfigPath(env)), "registry.json");
}

/**
 * Canonical shape of a real agent CONVERSATION id (claude session uuid / codex
 * rollout uuid). A `source:"run"` local-tmux entry that never learned the real
 * conversation writes its LABEL as `convId` (e.g. `convId:"llm-mesh"`), which is
 * NOT resumable (`claude --resume llm-mesh` fails). This predicate is how
 * `restore` tells a real, resumable conversation id apart from a label/slug that
 * only masquerades as one. Pure, exported for the reconciliation logic + tests.
 */
const CONVERSATION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function looksLikeConversationUuid(value: string | undefined): boolean {
  return value !== undefined && CONVERSATION_UUID_RE.test(value);
}

function isRestorePinnedCandidate(entry: RegistryEntry): boolean {
  return (
    entry.kind === "local-tmux" &&
    entry.source === "run" &&
    entry.sessionClass === "human" &&
    !entry.endedAt &&
    looksLikeConversationUuid(entry.convId)
  );
}

function shouldPreserveByRestorePin(entry: RegistryEntry): boolean {
  if (entry.restorePinned === false) return false;
  if (isRestorePinnedCandidate(entry)) return true;
  // Invariant: restore pin never preserves positively non-human rows (no implicit pin by absence).
  // As of 2026-08-08 this affects 0 lines — the 29 role=job rows with absent sessionClass are all kind=remote, already outside the perimeter by the kind/source gates; role==='job' is added by SYMMETRY with sessionClass==='background' so a positively non-human row is never pinned even when classless.
  if (entry.endedAt || entry.sessionClass === "background" || entry.role === "job") return false;
  return (
    entry.kind === "local-tmux" &&
    entry.source === "run" &&
    // Invariant: "unknown protects" inside the local-tmux/run restore-pin perimeter.
    // Restore-pin covers durable human local-tmux/run rows, while remote sessions
    // are deliberately out of the restore-pin perimeter.
    // As of 2026-08-08, the architect measured 29 sessionClass-absent lines; all were kind=remote, so this guard currently has no observed effect.
    (entry.sessionClass === "human" || entry.sessionClass === undefined)
  );
}

/**
 * 3-state registry READ (F2), extended by the rebase reconciliation (2026-08)
 * to carry PER-ROW unreadable rows instead of silently dropping them. The lie
 * this type removes: a corrupt/unreadable registry FILE used to flatten into
 * `[]` — indistinguishable from "no rows" — which let destructive acts
 * (stop/kill/relaunch) treat an UNPROVABLE local state as PROVEN ABSENCE and
 * fall through to a remote homonym. A SINGLE unreadable ROW inside an
 * otherwise-valid file used to be silently filtered out of "ok" the same
 * way — the same lie, at row granularity: a valid row plus an unreadable
 * TWIN of the same name resolved as if only the valid row existed. The read
 * now says which of the three it is, and the compiler enumerates every
 * caller:
 *  - "ok": the FILE was read and validated ("ok" with entries:[] includes the
 *    PROVABLY-empty ENOENT case — rows cannot exist without a file).
 *    `unreadable` carries every row that failed `isRegistryEntry` verbatim
 *    (raw, defensively typed) — absence must be provable BY IDENTITY, so a
 *    destructive caller resolving target X must check whether an unreadable
 *    row COULD be X, not merely whether the array is non-empty. A rotten
 *    legacy row must not disable the WHOLE tool — that would trade a lie for
 *    an outage — so a per-row failure never flips the file to "unknown".
 *  - "unknown": the FILE itself could not be read/parsed (ENOENT excluded —
 *    see "ok" above). Destructive callers MUST refuse; views may degrade but
 *    must never assert absence.
 * The unknown branch deliberately carries NO `entries`/`unreadable` fields,
 * so a caller cannot mechanically re-flatten it into an empty collection.
 */
export type RegistryReadResult =
  | {
      readonly state: "ok";
      readonly entries: RegistryEntry[];
      /** Raw rows that failed `isRegistryEntry`, preserved verbatim (never dropped). */
      readonly unreadable: readonly RawRow[];
    }
  | { readonly state: "unknown"; readonly reason: string };

/** A raw, unvalidated registry row — read DEFENSIVELY (it failed validation). */
export type RawRow = Record<string, unknown>;

// Returns the 3-state RegistryReadResult above
// ({state:"ok",entries,unreadable} | {state:"unknown",reason}), NOT a plain
// array — a bare `.map()`/`.find()`/`.some()`/`.every()` on the return value
// is a bug. tsc does NOT type-check `.js` files, so a signature change here
// is invisible to JS callers (e.g. packages/h2a/test/*.js) even though every
// `.ts` caller gets a compile error. Anyone widening/changing this return
// type MUST grep repo-wide for BOTH extensions before trusting the compiler
// to be exhaustive:
//   git grep -nE 'loadRegistry\b' -- '**/*.js' '**/*.ts' | grep -v loadRegistryWithDiagnostics
export function loadRegistry(
  path: string = resolveRegistryPath(),
): RegistryReadResult {
  const raw = rawRegistryRead(path);
  if (raw.state === "unknown") return raw;
  // B2 — WHOLE-FILE trace, same logic as the per-identity `unreadable` check
  // applied to the WHOLE file: this file was REBUILT from a registry the
  // write path could not read (rawRegistryEntriesForWrite moved the
  // unreadable bytes aside to a sibling registry.corrupt-*.json and rebuilt
  // from `[]`). Rows that lived in the corrupt bytes are NOT provably absent
  // from THIS read — a destructive caller must never treat "missing here"
  // as "no local session existed" while this trace is present. Every reader
  // (not just this one) must see "unknown", so this is checked on the READ
  // path (loadRegistry), never on rawRegistryRead itself — the write path
  // (rawRegistryEntriesForWrite) deliberately ignores this field so a
  // rebuilt-but-now-valid file keeps accepting new enrolments (REBUILDING is
  // allowed); only the "was something silently lost?" READ verdict is
  // poisoned, and only until the next successful write clears the trace.
  if (raw.rebuiltFromCorruptAt !== undefined) {
    return {
      state: "unknown",
      reason:
        `registry was rebuilt from an unreadable file at ${raw.rebuiltFromCorruptAt} ` +
        `(see registry.corrupt-*.json next to the registry) — rows from before the ` +
        `rebuild are not provably absent`,
    };
  }
  const entries: RegistryEntry[] = [];
  const unreadable: RawRow[] = [];
  for (const row of raw.rows) {
    if (isRegistryEntry(row)) {
      entries.push(row);
    } else if (row && typeof row === "object") {
      // Counter-mutant guard (PART-A producer): a row that fails
      // `isRegistryEntry` is TRANSPORTED, never dropped — dropping it here
      // is exactly the per-row lie this type exists to remove.
      unreadable.push(row as RawRow);
    }
    // A non-object row (string/number/null/etc.) cannot address any target
    // by identity (no id/label/tmuxSession to match against) — it is
    // discarded rather than carried as a formless "unreadable" row.
  }
  return { state: "ok", entries, unreadable };
}

type RawRegistryRead =
  | {
      readonly state: "ok";
      readonly rows: unknown[];
      /** Set when this FILE carries the B2 rebuilt-from-corrupt trace (the
       * top-level `rebuiltFromCorruptAt` field `saveRegistry` stamps on a
       * write that rebuilt from an unreadable file). Passed through as data
       * only — `rawRegistryRead` itself stays state:"ok" so the WRITE path
       * (rawRegistryEntriesForWrite) keeps treating a rebuilt-but-valid file
       * as writable; only `loadRegistry` (the READ path) turns this into an
       * "unknown" verdict for destructive callers. */
      readonly rebuiltFromCorruptAt?: string;
    }
  | { readonly state: "unknown"; readonly reason: string };

/** Raw `entries` array of the registry FILE, with the read state preserved. */
function rawRegistryRead(path: string): RawRegistryRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    // An ABSENT file is provable emptiness (rows cannot exist without a
    // file); every other read failure (EACCES, EIO, …) is UNKNOWN.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { state: "ok", rows: [] };
    }
    return {
      state: "unknown",
      reason: `registry file is unreadable (${(error as NodeJS.ErrnoException).code ?? "read error"})`,
    };
  }
  try {
    const parsed = JSON.parse(text);
    const entries = (parsed as { entries?: unknown })?.entries;
    if (!Array.isArray(entries)) {
      return { state: "unknown", reason: "registry has no entries array" };
    }
    const rebuiltFromCorruptAt = (parsed as { rebuiltFromCorruptAt?: unknown })
      ?.rebuiltFromCorruptAt;
    return {
      state: "ok",
      rows: entries,
      ...(typeof rebuiltFromCorruptAt === "string" ? { rebuiltFromCorruptAt } : {}),
    };
  } catch {
    return { state: "unknown", reason: "registry is corrupt (not valid JSON)" };
  }
}

/**
 * Move the unreadable bytes at `path` aside VERBATIM to a sibling
 * `registry.corrupt-<ts>-<pid>.json` (best-effort: a truly unreadable file,
 * e.g. EACCES, has nothing left to move — the rebuild still proceeds and is
 * still flagged by the caller). B2 — "REBUILDING is allowed. DESTROYING is
 * not.": called by `withRegistryLock` ONLY immediately before a write that
 * is actually about to REBUILD the file from `[]`, never on a mere read or a
 * `save:false` no-op (e.g. `prune` finding nothing to change on a corrupt
 * file) — otherwise a corrupt registry nothing ever mutates would spam a
 * fresh sibling file on every poll (`remote ls` calls `prune` every time).
 * Returns the rebuild timestamp to stamp on the save (the WHOLE-FILE trace
 * `loadRegistry` turns into "unknown" for every destructive reader).
 */
function moveAsideUnreadableRegistry(path: string): string {
  const at = new Date().toISOString();
  const corruptPath = join(
    dirname(path),
    `registry.corrupt-${at.replace(/[:.]/g, "-")}-${process.pid}.json`,
  );
  guardTestStateWrite(dirname(path));
  guardTestStateWrite(corruptPath);
  try {
    const original = readFileSync(path, "utf8");
    writeFileSync(corruptPath, original, "utf8");
  } catch {
    // Nothing readable to move aside (EACCES/EIO/ENOENT/…) — the rebuild
    // still proceeds and is still flagged so destructive readers stay
    // fail-closed.
  }
  return at;
}

/**
 * Pure identity match: does raw row `raw` (already known to have FAILED
 * `isRegistryEntry`) plausibly address `target` under the SAME identity rules
 * used to match a VALID row (id / label / exact tmuxSession / managed-name
 * candidates)? Shared by `unreadableRowsForTarget` (A2's per-identity poison
 * check inside `resolveManagedHost`) and the legacy path-based helper below.
 * Defensive: an unreadable row is read WITHOUT presuming a well-formed shape.
 */
function rawRowMatchesTarget(target: string, raw: RawRow): boolean {
  const requested = parseManagedSessionName(target);
  const candidates = requested ? [target] : managedSessionCandidates(target);
  const id = typeof raw.id === "string" ? raw.id : undefined;
  const label = typeof raw.label === "string" ? raw.label : undefined;
  const tmuxSession =
    typeof raw.tmuxSession === "string" ? raw.tmuxSession : undefined;
  if (requested) {
    return (
      tmuxSession === target ||
      (tmuxSession === undefined && id === requested.slug)
    );
  }
  return (
    id === target ||
    label === target ||
    (tmuxSession !== undefined && candidates.includes(tmuxSession))
  );
}

/**
 * Unreadable rows (from an ALREADY-READ `loadRegistry()` snapshot) that
 * plausibly address `target` under the resolver's identity rules. Pure — no
 * fs — so every caller consults the SAME snapshot instead of re-reading the
 * file (this is what `resolveManagedHost` calls for its per-identity poison
 * check, A2). THE RULE: absence must be provable BY IDENTITY — an unknown by
 * identity for X, never a global unknown that disables every OTHER identity.
 */
export function unreadableRowsForTarget(
  target: string,
  unreadable: readonly RawRow[],
): RawRow[] {
  return unreadable.filter((raw) => rawRowMatchesTarget(target, raw));
}

/**
 * Path-based convenience wrapper: performs its OWN registry read (a second
 * read when the caller already has one — prefer `unreadableRowsForTarget`
 * with an existing `loadRegistry()` snapshot when one is available, e.g.
 * inside `resolveManagedHost`). Raw rows in the registry FILE that FAIL
 * validation (e.g. `kind` absent or unreadable) but plausibly address
 * `target`. `loadRegistry()` cannot return them as `entries` — but a
 * DESTRUCTIVE caller must know the identity exists in an unreadable state:
 * such a row makes local host state UNKNOWN (fail closed, sol-2), never "no
 * local session" — which would let the act fall through to a REMOTE homonym.
 *
 * B3 — this is itself a RE-READ on a destructive path (a TOCTOU window: the
 * caller's own earlier read may have succeeded, then the registry became
 * unreadable strictly BETWEEN the two reads — another writer, a partial
 * write, disk pressure). A re-read inherits the SAME 3-state contract as the
 * first: a whole-file "unknown" here used to flatten to `[]` — "no
 * unreadable row for this identity" — which is indistinguishable from "the
 * row is fine" and let the caller fall through past this guard. Returns
 * `"unknown"` instead so the caller refuses exactly like any other unknown
 * registry read, never silently re-simplified into an empty collection.
 */
export function unreadableRegistryRowsForTarget(
  target: string,
  path: string = resolveRegistryPath(),
): RawRow[] | "unknown" {
  const read = loadRegistry(path);
  if (read.state === "unknown") return "unknown";
  return unreadableRowsForTarget(target, read.unreadable);
}

/**
 * Read the registry without collapsing a missing/corrupt file into an empty
 * collection.  Operational commands may rebuild their registry; the status
 * bar must instead render UNKNOWN rather than claim a truthful zero.
 */
export function loadRegistryWithDiagnostics(
  path: string = resolveRegistryPath(),
): { entries: RegistryEntry[]; known: boolean; reason?: string } {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const entries = (parsed as { entries?: unknown })?.entries;
    if (!Array.isArray(entries)) {
      return { entries: [], known: false, reason: "registry has no entries array" };
    }
    if (entries.some((entry) => !isRegistryEntry(entry))) {
      return { entries: [], known: false, reason: "registry contains an invalid entry" };
    }
    return { entries, known: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      entries: [],
      known: false,
      reason: code === "ENOENT" ? "registry is absent" : "registry is unreadable or malformed",
    };
  }
}

// ---------------------------------------------------------------------------
// Native-terminal PTY pgid persistence.
//
// Durable session identity (incl. pgid) lives in the single registry store BY
// DESIGN — h2a keeps ONE durable local store (the owner's SQLite direction);
// a separate native-terminal store would be exactly the heterogeneity being
// eliminated. This is NOT a layer leak from native-terminal/host.ts into the
// registry; do not remove this coupling. The pgid is stored on a real
// `RegistryEntry` row (same file, same lock, same atomic write as every other
// registry mutation) keyed by a namespaced id so it can never collide with a
// real claude/codex/agy session row. `tool`/`source`/`cwd` on that row are
// syntactically-required placeholders (RegistryTool/RegistrySource are closed
// enums built around CLI sessions, not arbitrary PTY commands) — the only
// consumer of this row is `readNativeTerminalPgid` below, which reads `.pgid`
// and ignores the rest. `kind: "local"` keeps the row OUT of `remote ls`
// (`localLsRows` only surfaces `kind: "local-tmux"`) and out of delegate's
// concurrency accounting (`role` is left unset, so `tryClaimSlot`/`listJobs`
// never see it).
// ---------------------------------------------------------------------------

const NATIVE_TERMINAL_PGID_ENTRY_ID_PREFIX = "native-terminal-pty:";

function nativeTerminalPgidEntryId(sessionId: string): string {
  return `${NATIVE_TERMINAL_PGID_ENTRY_ID_PREFIX}${sessionId}`;
}

/**
 * Persist a native-terminal PTY session's process-group id, durably, at
 * session CREATION time (see native-terminal/host.ts `create()`). Synchronous
 * (the registry write is sync) so a caller can treat a thrown error as "this
 * session's pgid did NOT get durably recorded" and refuse to create an
 * untracked, unreapable session.
 */
/** Owning-host attribution captured at PTY-creation time (see `RegistryEntry.ownerHostPid`). */
export type NativeTerminalPgidOwner = {
  pid: number;
  startTime?: number;
  /** Socket that host was serving (see `RegistryEntry.ownerHostSocketPath`). */
  socketPath?: string;
};

export function persistNativeTerminalPgid(
  sessionId: string,
  pgid: number,
  path: string = resolveRegistryPath(),
  owner?: NativeTerminalPgidOwner,
  leaderStartTime?: number,
  groupToken?: string,
): void {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) {
    throw new RangeError("pgid must be a positive safe integer");
  }
  const id = nativeTerminalPgidEntryId(sessionId);
  // The FRAME this row's pids and start-times are valid in, captured HERE rather
  // than passed in: a row without it cannot be re-proven by a later reader (see
  // `RegistryEntry.pgidPidNamespace`), so no caller may forget it.
  const pidNamespace = readPidNamespaceId();
  const bootId = readBootId();
  const machineId = readMachineId();
  withRegistryLock(path, (entries) => {
    const now = new Date().toISOString();
    const idx = entries.findIndex((e) => e.id === id);
    const entry: RegistryEntry = {
      id,
      tool: "claude",
      kind: "local",
      cwd: "",
      source: "scan",
      enrolledAt: idx >= 0 ? entries[idx]!.enrolledAt : now,
      lastSeenAt: now,
      pgid,
      ...(leaderStartTime !== undefined ? { pgidLeaderStartTime: leaderStartTime } : {}),
      ...(groupToken !== undefined ? { pgidGroupToken: groupToken } : {}),
      ...(pidNamespace !== undefined ? { pgidPidNamespace: pidNamespace } : {}),
      ...(bootId !== undefined ? { pgidBootId: bootId } : {}),
      ...(machineId !== undefined ? { pgidMachineId: machineId } : {}),
      ...(owner !== undefined ? { ownerHostPid: owner.pid } : {}),
      ...(owner?.startTime !== undefined ? { ownerHostStartTime: owner.startTime } : {}),
      ...(owner?.socketPath !== undefined ? { ownerHostSocketPath: owner.socketPath } : {}),
    };
    const next =
      idx >= 0
        ? entries.map((e, i) => (i === idx ? entry : e))
        : [...entries, entry];
    return { entries: next, result: undefined };
  });
}

/** Result of resolving a native-terminal session's durable pgid. */
export type NativeTerminalPgidLookup =
  | {
      status: "resolved";
      pgid: number;
      leaderStartTime?: number;
      groupToken?: string;
      /** The frame the two numbers above are valid in (see
       * `RegistryEntry.pgidPidNamespace`); absent on a row written before it. */
      pidNamespace?: string;
      bootId?: string;
      machineId?: string;
    }
  | { status: "unresolved"; reason: string };

/**
 * Resolve a native-terminal PTY session's durable pgid, for a reap that may
 * come from a host that never knew the session (e.g. a fresh host started
 * after the owning host was killed).
 *
 * Reads via `loadRegistryWithDiagnostics`, NEVER via the plain `loadRegistry`
 * array reader: `loadRegistry` silently flattens a corrupt/unreadable
 * registry to `[]`, which would conflate two very different situations —
 * "this session genuinely has no recorded pgid" vs. "the registry could not
 * be read at all". A reaper must tell those apart: an unreadable registry
 * must NEVER be treated as "nothing to reap" (that recreates the exact
 * invisible-orphan bug this mechanism exists to close), so it is reported as
 * `unresolved` with a diagnostic reason, loudly, by the caller (see
 * `NativeTerminalHost#reapOrphan`), which must never guess a pgid or kill
 * silently on either branch below.
 *
 * (If/when a future 3-state `loadRegistry` lands — `state: "ok" | "unknown"`
 * — the migration is a refinement of the condition below, not a new branch:
 * map `state: "unknown"` to the same `unresolved` result.)
 */
export function readNativeTerminalPgid(
  sessionId: string,
  path: string = resolveRegistryPath(),
): NativeTerminalPgidLookup {
  const diagnostics = loadRegistryWithDiagnostics(path);
  if (!diagnostics.known) {
    return {
      status: "unresolved",
      reason: `registry unreadable: ${diagnostics.reason ?? "unknown reason"}`,
    };
  }
  const id = nativeTerminalPgidEntryId(sessionId);
  const entry = diagnostics.entries.find((e) => e.id === id);
  if (!entry || typeof entry.pgid !== "number") {
    return {
      status: "unresolved",
      reason: `no pgid recorded for terminal session ${sessionId}`,
    };
  }
  return {
    status: "resolved",
    pgid: entry.pgid,
    ...(typeof entry.pgidLeaderStartTime === "number"
      ? { leaderStartTime: entry.pgidLeaderStartTime }
      : {}),
    ...(typeof entry.pgidGroupToken === "string"
      ? { groupToken: entry.pgidGroupToken }
      : {}),
    ...(typeof entry.pgidPidNamespace === "string"
      ? { pidNamespace: entry.pgidPidNamespace }
      : {}),
    ...(typeof entry.pgidBootId === "string" ? { bootId: entry.pgidBootId } : {}),
    ...(typeof entry.pgidMachineId === "string"
      ? { machineId: entry.pgidMachineId }
      : {}),
  };
}

/** One native-terminal-pty row, decoded from its namespaced registry id. */
export type NativeTerminalPgidEntry = Readonly<{
  sessionId: string;
  pgid: number;
  /** Identity anchors retained for classification before deriving owners. */
  frame: DurableProcFrame;
  owner?: NativeTerminalPgidOwner;
  /**
   * The row's `pgidGroupToken`, carried so a reconcile pass can COMPARE-AND-
   * DELETE on the identity it actually snapshotted (see
   * `pruneNativeTerminalPgidEntry`), not merely on the session id. Absent on a
   * legacy row, which then constrains the delete by pgid alone.
   */
  groupToken?: string;
}>;

/** Outcome of enumerating every native-terminal-pty row in the registry. */
export type NativeTerminalPgidSnapshot =
  | { known: true; entries: ReadonlyArray<NativeTerminalPgidEntry> }
  | { known: false; reason: string };

/**
 * Enumerate every durably-persisted native-terminal PTY session, for a
 * reconcile pass that must decide, PER ENTRY, whether its owning host is
 * proven dead (see `reconcileDeadHostOrphans` in native-terminal/host.ts, the
 * sole consumer). Reads via `loadRegistryWithDiagnostics` for the same reason
 * `readNativeTerminalPgid` does: an unreadable registry must never collapse
 * to "zero entries" — that would silently make a reconcile pass reap
 * (or skip) NOTHING while believing it saw the whole truth.
 */
export function listNativeTerminalPgidEntries(
  path: string = resolveRegistryPath(),
): NativeTerminalPgidSnapshot {
  const diagnostics = loadRegistryWithDiagnostics(path);
  if (!diagnostics.known) {
    return { known: false, reason: diagnostics.reason ?? "unknown reason" };
  }
  const entries: NativeTerminalPgidEntry[] = [];
  for (const e of diagnostics.entries) {
    if (!e.id.startsWith(NATIVE_TERMINAL_PGID_ENTRY_ID_PREFIX)) continue;
    if (typeof e.pgid !== "number") continue;
    const sessionId = e.id.slice(NATIVE_TERMINAL_PGID_ENTRY_ID_PREFIX.length);
    const entry: {
      sessionId: string;
      pgid: number;
      frame: DurableProcFrame;
      owner?: NativeTerminalPgidOwner;
      groupToken?: string;
    } = {
      sessionId,
      pgid: e.pgid,
      frame: { pidNamespace: e.pgidPidNamespace, bootId: e.pgidBootId, machineId: e.pgidMachineId },
    };
    if (typeof e.pgidGroupToken === "string") entry.groupToken = e.pgidGroupToken;
    if (typeof e.ownerHostPid === "number") {
      const owner: NativeTerminalPgidOwner = { pid: e.ownerHostPid };
      if (typeof e.ownerHostStartTime === "number") owner.startTime = e.ownerHostStartTime;
      if (typeof e.ownerHostSocketPath === "string") owner.socketPath = e.ownerHostSocketPath;
      entry.owner = owner;
    }
    entries.push(entry);
  }
  return { known: true, entries };
}

/**
 * Whether `entry` is a native-terminal PTY row `listNativeTerminalPgidEntries`
 * decodes an OWNER from (namespaced id + numeric pgid + owner pid). Exported
 * so a reader that must classify EVERY attributed row by frame and then probe
 * only the CURRENT-boot owner rows (native-terminal/server.ts's endpoint
 * absence proof) scopes its probe exactly like the snapshot decoder does,
 * from the SAME registry read.
 */
export function isNativeTerminalPgidOwnerRow(
  entry: RegistryEntry,
): entry is RegistryEntry & { pgid: number; ownerHostPid: number } {
  return (
    entry.id.startsWith(NATIVE_TERMINAL_PGID_ENTRY_ID_PREFIX) &&
    typeof entry.pgid === "number" &&
    typeof entry.ownerHostPid === "number"
  );
}

/**
 * Outcome of pruning one native-terminal-pty row. Three states, never collapsed:
 *
 *  - `"pruned"` — the row matched `expected` and was deleted;
 *  - `"kept"` — there was nothing to delete: no such row (already pruned by a
 *    concurrent pass, or never existed), or the STORED row no longer matches
 *    `expected`, i.e. it belongs to someone else now;
 *  - `"lock-unavailable"` — only with `waitForLock: false`: another process held
 *    the registry lock, so nothing was read or written at all. NOT "kept": the
 *    caller learned nothing and may retry.
 */
export type NativeTerminalPruneOutcome = "pruned" | "kept" | "lock-unavailable";

/**
 * Remove a single native-terminal-pty row once its orphan group has been
 * reaped (or it is otherwise confirmed handled).
 *
 * COMPARE-AND-DELETE. Rows are keyed by session id ALONE and session ids are
 * caller-chosen (`op.ts --id`), so the same id is legitimately reincarnated by a
 * LIVE host — deleting "the row for this id" would then delete a live PTY tree's
 * only durable record, the invisible orphan the whole native-terminal reaping
 * mechanism exists to prevent. `expected` therefore states what the caller
 * proved something about, and the row is deleted only while it STILL says that,
 * re-read inside the same critical section as the delete. A caller that omits a
 * field does not constrain it (a legacy row carries no `pgidGroupToken`).
 *
 * The lock itself is BEST-EFFORT (bounded spin, then last-writer-wins — see
 * file-lock.ts): this narrows the rewrite window to one uncontended critical
 * section, it does not make the compare-and-delete atomic against a writer that
 * proceeded without the lock.
 */
export function pruneNativeTerminalPgidEntry(
  sessionId: string,
  path: string = resolveRegistryPath(),
  expected?: { pgid?: number; groupToken?: string },
  options?: { waitForLock?: boolean },
): NativeTerminalPruneOutcome {
  const id = nativeTerminalPgidEntryId(sessionId);
  const prune = (entries: RegistryEntry[]) => {
    const idx = entries.findIndex((e) => e.id === id);
    const stored = idx < 0 ? undefined : entries[idx]!;
    if (stored === undefined) {
      return { entries, result: "kept" as NativeTerminalPruneOutcome, save: false };
    }
    if (expected?.pgid !== undefined && stored.pgid !== expected.pgid) {
      return { entries, result: "kept" as NativeTerminalPruneOutcome, save: false };
    }
    if (
      expected?.groupToken !== undefined &&
      stored.pgidGroupToken !== expected.groupToken
    ) {
      return { entries, result: "kept" as NativeTerminalPruneOutcome, save: false };
    }
    const next = entries.slice(0, idx).concat(entries.slice(idx + 1));
    return { entries: next, result: "pruned" as NativeTerminalPruneOutcome };
  };
  if (options?.waitForLock === false) {
    const attempt = tryWithRegistryLock(path, prune);
    return attempt.ran ? attempt.result : "lock-unavailable";
  }
  return withRegistryLock(path, prune);
}

const VALID_STOP_EFFECT_STATES: ReadonlySet<string> = new Set([
  "pending",
  "effect.succeeded",
  "effect.failed",
  "effect.unknown",
  "effect.reconciled",
]);

function isOwnerStopIntent(raw: unknown): raw is OwnerStopIntent {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const s = raw as Record<string, unknown>;
  return (
    typeof s.opId === "string" &&
    s.opId.length > 0 &&
    typeof s.revision === "number" &&
    Number.isInteger(s.revision) &&
    s.revision >= 0 &&
    typeof s.state === "string" &&
    VALID_STOP_EFFECT_STATES.has(s.state) &&
    typeof s.requestedAt === "string" &&
    typeof s.updatedAt === "string" &&
    (s.convId === undefined || typeof s.convId === "string") &&
    (s.reason === undefined || typeof s.reason === "string") &&
    (s.detail === undefined || typeof s.detail === "string") &&
    (s.nativeStop === undefined || isNativeOwnerStopEvidence(s.nativeStop))
  );
}

function isNativeOwnerStopEvidence(raw: unknown): raw is NativeOwnerStopEvidence {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const evidence = raw as Record<string, unknown>;
  return typeof evidence.managedName === "string" &&
    typeof evidence.generation === "string" &&
    typeof evidence.incarnation === "string" &&
    (evidence.verifiedConvId === undefined || typeof evidence.verifiedConvId === "string") &&
    (evidence.launch === undefined || (evidence.launch !== null && typeof evidence.launch === "object"));
}

/** Exact conversation id guard: never treats a bare label or empty string as a conversation identity. */
export function isExactConversationId(
  convId: string | undefined,
  label?: string,
): convId is string {
  return typeof convId === "string" && convId.length > 0 && convId !== label;
}

/**
 * True while an entry carries a durable owner-stop posture (`restorePolicy: "manual"`,
 * or an in-flight `pending` / unresolved `effect.unknown` stop intent).
 *
 * `restorePolicy: "manual"` is ALSO the posture the restore plan stamps on any
 * session it scans in a worktree that one convId-less stop already covered, and
 * that stamp outlives the boot that wrote it. So when the entry names a boot
 * other than the reader's, only an EXPLICIT stop intent — recorded by an actual
 * stop action — still reads as an owner stop; a bare `manual` posture written in
 * a previous boot is a restore-plan artifact, not a human decision, and the row
 * must read as interrupted (`authenticated: false`) instead of "arrêt manuel".
 */
export function isEntryStoppedByOwner(
  entry: Pick<RegistryEntry, "restorePolicy" | "stopIntent" | "pgidBootId" | "bootId"> | undefined,
  opts: { readonly currentBootId?: string | undefined } = {},
): boolean {
  return bootAwareStoppedByOwner(entry, opts.currentBootId ?? readBootId());
}

/**
 * `isEntryStoppedByOwner` with the reader's boot id already resolved. Internal
 * so that ONE reader (a snapshot, a restore plan) resolves the epoch once and
 * every row of that pass is judged against the same one.
 */
function bootAwareStoppedByOwner(
  entry: Pick<RegistryEntry, "restorePolicy" | "stopIntent" | "pgidBootId" | "bootId"> | undefined,
  currentBootId: string | undefined,
): boolean {
  if (!entry) return false;
  if (stopPostureFromAnotherBoot(entry, currentBootId)) return false;
  const st = entry.stopIntent?.state;
  if (st === "pending" || st === "effect.unknown") return true;
  if (entry.restorePolicy !== "manual") return false;
  // On a boot-stamped row (written by a version where every explicit `h2a stop`
  // records a `stopIntent`), a bare `restorePolicy: "manual"` without an active
  // `stopIntent` is not an owner stop: an OOM/kill in the same boot must read
  // as interrupted, not "arrêt manuel". Unstamped legacy rows keep the old rule.
  const hasBootStamp = isWellFormedBootId(entry.bootId) || isWellFormedBootId(entry.pgidBootId);
  if (hasBootStamp) {
    return st !== undefined && st !== "effect.reconciled";
  }
  return true;
}

/**
 * True when the row's stop posture was written during a PREVIOUS boot, i.e. it
 * cannot be an owner decision taken in this epoch.
 *
 * The decisive stamp is the row's OWN `bootId`, written by every writer of a
 * stop posture: `recordOwnerStopIntent`, `finalizeOwnerStopIntent` and
 * `markStoppedByOwner` stamp it, so an explicit `h2a stop` taken in THIS boot
 * names this boot and keeps its force whatever its PTY frame says. A row
 * without a stamp of its own (written before this field shipped) falls back to
 * its PTY-group frame (`pgidBootId`, written by `persistNativeTerminalPgid`),
 * because a PTY group cannot outlive the boot that created it and nothing but
 * a row observation rewrote that frame. A malformed stamp never proves
 * anything: it does not erase an owner stop.
 */
function stopPostureFromAnotherBoot(
  entry: Pick<RegistryEntry, "pgidBootId" | "bootId" | "stopIntent">,
  currentBootId: string | undefined,
): boolean {
  return rowRecordedUnderAnotherBoot(entry, currentBootId);
}

function isRegistryEntry(raw: unknown): raw is RegistryEntry {
  if (!raw || typeof raw !== "object") return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    (e.tool === "claude" || e.tool === "codex" || e.tool === "agy" || e.tool === "muse" || e.tool === "vibe") &&
    (e.kind === "local-tmux" || e.kind === "local-native" || e.kind === "local" || e.kind === "remote") &&
    typeof e.cwd === "string" &&
    typeof e.enrolledAt === "string" &&
    typeof e.lastSeenAt === "string" &&
    (e.source === "run" ||
      e.source === "hook" ||
      e.source === "scan" ||
      e.source === "remote") &&
    (e.sessionClass === undefined ||
      e.sessionClass === "human" ||
      e.sessionClass === "background") &&
    (e.role === undefined || e.role === "job") &&
    // A job marked human is an invalid/tampered record, never a restoreable
    // exception. Historical jobs without a class remain readable but fail closed.
    !(e.role === "job" && e.sessionClass === "human") &&
    (e.delegationOrigin === undefined ||
      e.delegationOrigin === "mcp:h2a_run" ||
      e.delegationOrigin === "cli:h2a-delegate") &&
    (e.pid === undefined || (typeof e.pid === "number" && Number.isInteger(e.pid) && e.pid > 0)) &&
    (e.pgid === undefined || (typeof e.pgid === "number" && Number.isInteger(e.pgid) && e.pgid > 0)) &&
    (e.pgidLeaderStartTime === undefined ||
      (typeof e.pgidLeaderStartTime === "number" &&
        Number.isInteger(e.pgidLeaderStartTime) &&
        e.pgidLeaderStartTime >= 0)) &&
    (e.pgidGroupToken === undefined || typeof e.pgidGroupToken === "string") &&
    (e.bootId === undefined || (typeof e.bootId === "string" && e.bootId.length > 0)) &&
    (e.ownerHostPid === undefined ||
      (typeof e.ownerHostPid === "number" && Number.isInteger(e.ownerHostPid) && e.ownerHostPid > 0)) &&
    (e.ownerHostStartTime === undefined ||
      (typeof e.ownerHostStartTime === "number" &&
        Number.isInteger(e.ownerHostStartTime) &&
        e.ownerHostStartTime >= 0)) &&
    (e.ownerHostSocketPath === undefined || typeof e.ownerHostSocketPath === "string") &&
    (e.pgidPidNamespace === undefined || typeof e.pgidPidNamespace === "string") &&
    (e.pgidBootId === undefined || typeof e.pgidBootId === "string") &&
    (e.pgidMachineId === undefined || typeof e.pgidMachineId === "string") &&
    (e.delegatorInstance === undefined || typeof e.delegatorInstance === "string") &&
    (e.delegatorTmuxSession === undefined || typeof e.delegatorTmuxSession === "string") &&
    (e.restorePinned === undefined || typeof e.restorePinned === "boolean") &&
    (e.restorePolicy === undefined || e.restorePolicy === "auto" || e.restorePolicy === "manual") &&
    (e.restorePolicyUpdatedAt === undefined || typeof e.restorePolicyUpdatedAt === "string") &&
    (e.restorePolicyRevision === undefined ||
      (typeof e.restorePolicyRevision === "number" &&
        Number.isInteger(e.restorePolicyRevision) &&
        e.restorePolicyRevision >= 0)) &&
    (e.stopIntent === undefined || isOwnerStopIntent(e.stopIntent)) &&
    (e.remoteControlName === undefined ||
      e.remoteControlName === null ||
      typeof e.remoteControlName === "string") &&
    (e.memoryMaxBytes === undefined ||
      e.memoryMaxBytes === null ||
      (typeof e.memoryMaxBytes === "number" &&
        Number.isSafeInteger(e.memoryMaxBytes) &&
        e.memoryMaxBytes > 0)) &&
    (e.launchConfigCapturedAt === undefined ||
      typeof e.launchConfigCapturedAt === "string")
  );
}

/**
 * Atomic write: tmp file in the same dir, then rename. `preserved` carries
 * raw rows that FAIL validation (e.g. `kind` unreadable): they are written
 * back verbatim so a load-mutate-save cycle never silently ERASES an
 * unreadable row from the file (sol-2 — an erased row turns "host state
 * unknown" into "no local session", re-routing destructive acts).
 *
 * `rebuiltFromCorruptAt` (B2) stamps the WHOLE-FILE trace when this save is
 * the rebuild that followed a whole-file-unknown read: `loadRegistry` turns
 * its presence into an "unknown" verdict for every subsequent READ, until a
 * later `saveRegistry` call (one that did NOT rebuild from corrupt) omits it
 * again and the trace clears.
 */
function saveRegistry(
  entries: RegistryEntry[],
  path: string,
  preserved: unknown[] = [],
  rebuiltFromCorruptAt?: string,
  durable = false,
): void {
  const dir = dirname(path);
  // One temp name per process, as before the durable write (L3.1): saveRegistry
  // is synchronous, so two saves of one process never interleave, and a stale
  // temp left by a crashed process of the same pid is truncated, not fatal.
  const tmp = `${path}.tmp.${process.pid}`;
  guardTestStateWrite(dir);
  guardTestStateWrite(path);
  guardTestStateWrite(tmp);
  mkdirSync(dir, { recursive: true });
  const body: { version: 1; entries: unknown[]; rebuiltFromCorruptAt?: string } = {
    version: 1,
    entries: [...entries, ...preserved],
  };
  if (rebuiltFromCorruptAt !== undefined) {
    body.rebuiltFromCorruptAt = rebuiltFromCorruptAt;
  }
  const payload = JSON.stringify(body, null, 2);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeSync(fd, payload, null, "utf8");
    if (durable) {
      fsyncSync(fd);
    }
    closeSync(fd);
    fd = undefined;
    guardTestStateMove(tmp, path);
    renameSync(tmp, path);
    if (durable) {
      try {
        const dirFd = openSync(dir, "r");
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Directory fsync is best-effort on filesystems that disallow O_RDONLY dir sync.
      }
    }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Cross-process lock for load-modify-save mutations (S2/S3 fix).
//
// The registry is read-modified-written by CONCURRENT processes — `delegate`,
// the conductor, and the claude SessionEnd hook can all mutate it at once.
// Without a lock, two writers each load the same snapshot, modify a disjoint
// entry, and the last `saveRegistry` wins → the other's enroll/advance is LOST.
// The same race makes the concurrency cap leaky: `delegate` checks
// `hasFreeSlot` then enrolls-as-running in two steps, so N delegations racing
// can all see a free slot and overshoot the cap.
//
// The registry is LOCAL ONLY (the CLI writes it; pods never touch it — they have
// no access to ~/.config/.../registry.json), so a LOCAL file lock is sufficient
// — there is no cross-host writer to coordinate with. The primitive itself lives
// in `file-lock.ts` (shared with the session-lease side-store); its bounded,
// best-effort contract is documented there.
// ---------------------------------------------------------------------------

/**
 * Run `fn` under the registry lock: load the current entries, let `fn` mutate
 * them (and compute a return value), then persist atomically — all inside ONE
 * critical section, so concurrent processes serialize and no enroll/advance is
 * lost. `fn` returns `{ entries, result, save? }`: `entries` is what to save
 * (return the same array you mutated), `result` is passed back to the caller, and
 * `save:false` skips the write entirely (a read-only no-op must not rewrite — nor
 * create — the file). If the lock can't be taken (a crashed holder, contention
 * storm), we proceed WITHOUT it rather than block a hook — best-effort,
 * last-writer-wins as before. Exported for tests.
 */
const nativeCreationTurns = new Set<string>();

function guardRegistryLockPaths(path: string): void {
  guardTestStateWrite(dirname(path));
  guardTestStateWrite(path);
  guardTestStateWrite(`${path}.lock`);
}

function releaseRegistryLockSafely(fd: number, path: string): void {
  const lockPath = `${path}.lock`;
  try {
    guardTestStateWrite(path);
    guardTestStateWrite(lockPath);
    const held = fstatSync(fd);
    const current = lstatSync(lockPath);
    if (held.dev !== current.dev || held.ino !== current.ino || current.isSymbolicLink()) {
      closeSync(fd);
      return;
    }
  } catch {
    try { closeSync(fd); } catch { /* ignore */ }
    return;
  }
  releaseFileLock(fd, path);
}

/** Wait before PTY spawn, then run the existing synchronous creation and
 * durable write in that same turn. Retains the registry's 4 s best-effort
 * contract; no await is allowed inside operation. */
export async function withNativeCreationRegistryTurn<T>(path: string, operation: () => T, signal?: AbortSignal): Promise<T> {
  guardRegistryLockPaths(path);
  const fd = await acquireFileLockAsync(path, signal);
  try {
    signal?.throwIfAborted();
    nativeCreationTurns.add(path);
    return operation();
  } finally {
    nativeCreationTurns.delete(path);
    if (fd !== undefined) releaseRegistryLockSafely(fd, path);
  }
}

export function withRegistryLock<T>(
  path: string,
  fn: (entries: RegistryEntry[]) => {
    entries: RegistryEntry[];
    result: T;
    save?: boolean;
  },
): T {
  guardRegistryLockPaths(path);
  return runUnderRegistryLock(nativeCreationTurns.has(path) ? undefined : acquireFileLock(path), path, fn);
}

/**
 * `withRegistryLock` for a mutation that must NOT block: the lock is attempted
 * ONCE (`tryAcquireFileLock`) and, when another process holds it right now, `fn`
 * does not run at all and this returns `{ ran: false }` — the caller retries
 * later or gives up.
 *
 * Why this variant exists: taking the lock costs up to LOCK_MAX_WAIT_MS of
 * synchronous waiting (see file-lock.ts), which is fine for a CLI act and unacceptable on
 * a long-lived server's event loop. A hygiene-only mutation there is better
 * postponed than paid for in frozen I/O — see the PTY-exit prune in
 * native-terminal/host.ts. Note the asymmetry with `withRegistryLock`, which
 * runs `fn` even when the lock could not be taken (best-effort,
 * last-writer-wins): here "not now" is reported instead, never silently
 * downgraded to an unlocked write.
 */
export function tryWithRegistryLock<T>(
  path: string,
  fn: (entries: RegistryEntry[]) => {
    entries: RegistryEntry[];
    result: T;
    save?: boolean;
  },
): { ran: true; result: T } | { ran: false } {
  guardRegistryLockPaths(path);
  const fd = tryAcquireFileLock(path);
  if (fd === undefined) return { ran: false };
  return { ran: true, result: runUnderRegistryLock(fd, path, fn) };
}

function runUnderRegistryLock<T>(
  fd: number | undefined,
  path: string,
  fn: (entries: RegistryEntry[]) => {
    entries: RegistryEntry[];
    result: T;
    save?: boolean;
  },
): T {
  try {
    // WRITE-path raw read: enrolment deliberately REBUILDS a missing/corrupt
    // registry (a hiccup must not brick every future enrolment), so an
    // unknown state flattens to `[]` for `fn`'s input — but see below: the
    // corrupt BYTES are moved aside (never overwritten in place) before any
    // write that actually rebuilds from that `[]`.
    const raw = rawRegistryRead(path);
    const rows = raw.state === "ok" ? raw.rows : [];
    const { entries, result, save } = fn(rows.filter(isRegistryEntry));
    if (save !== false) {
      // B2 — "REBUILDING is allowed. DESTROYING is not.": only reached when
      // a write is ACTUALLY about to rebuild the file, never on a read-only
      // `save:false` no-op (prune finding nothing to change on a corrupt
      // file must not spam a fresh registry.corrupt-*.json on every poll).
      const rebuiltFromCorruptAt =
        raw.state === "unknown" ? moveAsideUnreadableRegistry(path) : undefined;
      // Unreadable rows are preserved verbatim: a mutation of the VALID
      // entries must never erase what it could not read (sol-2).
      saveRegistry(
        entries,
        path,
        rows.filter((row) => !isRegistryEntry(row)),
        rebuiltFromCorruptAt,
      );
    }
    return result;
  } finally {
    if (fd !== undefined) releaseRegistryLockSafely(fd, path);
  }
}

/**
 * Upsert by id. A re-enroll refreshes lastSeenAt, merges the new fields over
 * the stored ones, and REVIVES an ended entry (endedAt is dropped) — e.g. a
 * claude SessionStart on a resumed conversation.
 */
export function enroll(
  input: EnrollInput,
  path: string = resolveRegistryPath(),
): RegistryEntry {
  return withRegistryLock(path, (entries) => {
    const entry = applyEnroll(entries, input);
    return { entries, result: entry };
  });
}

/**
 * Rewrite ONE row through a pure mapper, under the registry lock.
 *
 * The mapper's result is re-validated BEFORE anything is written: a row that
 * cannot be read coherently must FAIL the mutation, never be "repaired" by
 * overwriting the fields the caller could not interpret. Returns false when no
 * row with that id exists, so a missing row is never read as a capture.
 */
export function updateRegistryEntry(
  id: string,
  path: string,
  map: (entry: RegistryEntry) => RegistryEntry,
): boolean {
  return withRegistryLock(path, (entries) => {
    const index = entries.findIndex((entry) => entry.id === id);
    if (index < 0) return { entries, result: false, save: false };
    const next = map(entries[index]!);
    if (!isRegistryEntry(next)) {
      throw new Error(
        `registry row ${id} cannot be updated: the result does not validate as a RegistryEntry`,
      );
    }
    entries[index] = next;
    return { entries, result: true };
  });
}

/**
 * Remove registry rows BY ID under the registry lock (same atomic-write
 * contract as every other mutation: unreadable rows are preserved verbatim).
 * Used by the `run --resume` self-heal to prune PROVABLY-DEAD rows that pin
 * conflicting launch options — never call it for a row whose session was not
 * positively proven dead ("unknown" is not death). Returns the number of
 * removed rows.
 */
export function removeRegistryRowsById(
  ids: readonly string[],
  path: string = resolveRegistryPath(),
): number {
  if (ids.length === 0) return 0;
  const wanted = new Set(ids);
  return withRegistryLock(path, (entries) => {
    const kept = entries.filter((entry) => !wanted.has(entry.id));
    if (kept.length === entries.length) {
      return { entries, result: 0, save: false };
    }
    return { entries: kept, result: entries.length - kept.length };
  });
}

/**
 * Persist the REAL conversation id back onto run entries whose `convId` had been
 * a stale label (the run↔hook reconciliation resolved it). `updates` maps an
 * entry id → the resolved conversation id. Only entries that still differ are
 * rewritten, so this is idempotent and a no-op once every session is resolved.
 * Nothing else on the entry is touched (no lastSeenAt bump — this is not
 * liveness activity, just a metadata correction). Returns the number rewritten.
 * Best-effort persistence so `restore` emits durable state instead of
 * re-deriving the mapping (an fs scan of the transcripts) on every run.
 */
export function persistReconciledConvIds(
  updates: ReadonlyMap<string, string>,
  path: string = resolveRegistryPath(),
): number {
  if (updates.size === 0) return 0;
  return withRegistryLock(path, (entries) => {
    let changed = 0;
    for (const [id, convId] of updates) {
      const entry = entries.find((e) => e.id === id);
      if (!entry || entry.convId === convId) continue;
      entry.convId = convId;
      changed += 1;
    }
    return changed === 0
      ? { entries, result: 0, save: false }
      : { entries, result: changed };
  });
}

/**
 * Strict locked mutation boundary for durable owner intents (`ARCH.md §1 L3.1`):
 * unlike best-effort `withRegistryLock`, this NEVER proceeds without holding the
 * lock and NEVER silently ignores a corrupt registry or write error.
 */
function withStrictRegistryLock<T>(
  path: string,
  fn: (entries: RegistryEntry[]) => {
    entries: RegistryEntry[];
    result: T;
    save?: boolean;
  },
): T {
  guardRegistryLockPaths(path);
  const alreadyHeld = nativeCreationTurns.has(path);
  const fd = alreadyHeld ? undefined : acquireFileLock(path);
  if (!alreadyHeld && fd === undefined) {
    throw new Error(`failed to acquire registry lock for ${path}`);
  }
  try {
    const raw = rawRegistryRead(path);
    if (raw.state === "unknown") {
      throw new Error(raw.reason);
    }
    const { entries, result, save } = fn(raw.rows.filter(isRegistryEntry));
    if (save !== false) {
      // ARCH.md §1 L3.1: strict stop-intent mutations always fsync file + dir
      // before returning so the durable intent precedes any stop signal.
      saveRegistry(
        entries,
        path,
        raw.rows.filter((row) => !isRegistryEntry(row)),
        undefined,
        true,
      );
    }
    return result;
  } finally {
    if (fd !== undefined) releaseRegistryLockSafely(fd, path);
  }
}

export type OwnerStopTarget = {
  id?: string;
  managedName?: string;
  convId?: string;
  tool?: RegistryTool;
  kind?: "local-native" | "local-tmux" | "local";
  cwd?: string;
  label?: string;
  reason?: string;
  nativeStop?: Readonly<{ generation: string; incarnation: string; bindingConvId?: string }>;
};

function nativeOwnerStopLaunch(row: RegistryEntry): NativeOwnerStopLaunch | undefined {
  const config = readLaunchConfig(row);
  if (!row.cwd || (row.tool === "claude" && (
    config.state === "unknown-legacy" ||
    (row.remoteControlName !== null && !isRemoteControlName(row.remoteControlName))
  ))) {
    return undefined;
  }
  return {
    tool: row.tool,
    cwd: row.cwd,
    ...(row.gatewayMode !== undefined ? { gatewayMode: row.gatewayMode } : {}),
    ...(row.gatewayProvenance !== undefined ? { gatewayProvenance: row.gatewayProvenance } : {}),
    ...(row.bare !== undefined ? { bare: row.bare } : {}),
    ...(row.launchConfigCapturedAt !== undefined ? { launchConfigCapturedAt: row.launchConfigCapturedAt } : {}),
    ...(config.remoteControlName !== undefined ? { remoteControlName: config.remoteControlName } : {}),
    ...(config.memoryMaxBytes !== undefined ? { memoryMaxBytes: config.memoryMaxBytes } : {}),
  };
}

export function ownerStoppedRestartIdentity(row: RegistryEntry):
  | { state: "stop-unconfirmed" | "conversation-unverified" | "launch-unverified" }
  | { state: "verified"; convId: string; launch: NativeOwnerStopLaunch } {
  const intent = row.stopIntent;
  if (row.kind !== "local-native" || row.restorePolicy !== "manual" ||
    (intent?.state !== "effect.succeeded" && intent?.state !== "effect.reconciled") ||
    intent.revision !== row.restorePolicyRevision) {
    return { state: "stop-unconfirmed" };
  }
  const evidence = intent.nativeStop;
  if (!evidence?.generation || !evidence.incarnation || evidence.managedName !== row.tmuxSession ||
    !parseManagedSessionName(evidence.managedName) || !isExactConversationId(row.convId, row.label) ||
    row.convId !== intent.convId || row.convId !== evidence.verifiedConvId) {
    return { state: "conversation-unverified" };
  }
  const launch = nativeOwnerStopLaunch(row);
  if (!launch || !evidence.launch ||
    Object.keys(launch).length !== Object.keys(evidence.launch).length ||
    (Object.keys(launch) as (keyof NativeOwnerStopLaunch)[]).some((key) => launch[key] !== evidence.launch?.[key])) {
    return { state: "launch-unverified" };
  }
  return { state: "verified", convId: row.convId, launch };
}

type OwnerStopExpected = { convId: string; managedName: string; launch: NativeOwnerStopLaunch };
export function verifyOwnerStopAuthorityUnderLock(targetId: string, opId: string, revision: number,
  expected: OwnerStopExpected, opts: RegistryOpts & { readonly currentBootId?: string } = {},
): { ok: true } | { ok: false; code: string; message: string } {
  try {
    return withStrictRegistryLock<{ ok: true } | { ok: false; code: string; message: string }>(
      opts.path ?? resolveRegistryPath(), (entries) => {
      const no = (code: string, message: string) =>
        ({ entries, result: { ok: false as const, code, message }, save: false });
      const rank = ({ endedAt, stopIntent, restorePolicyRevision }: RegistryEntry): number =>
        (endedAt ? 0 : 1e9) + (stopIntent?.revision ?? restorePolicyRevision ?? 0);
      const e = entries.filter((r) => r.id === targetId && r.kind === "local-native" && r.role === undefined &&
        r.sessionClass !== "background" && (!r.endedAt || r.stopIntent)).sort((a, b) => rank(b) - rank(a))[0];
      if (!e?.stopIntent || !isEntryStoppedByOwner(e, { currentBootId: opts.currentBootId }))
        return no("stop-unconfirmed", `no active owner-stop for ${targetId}.`);
      if (e.stopIntent.opId !== opId) return no("stop-operation-mismatch", `opId mismatch (${opId}).`);
      const id = ownerStoppedRestartIdentity(e);
      if (id.state !== "verified") return no(id.state, `cannot resume ${targetId}: ${id.state}.`);
      if (id.convId !== expected.convId || e.tmuxSession !== expected.managedName)
        return no("conversation-unverified", `cannot resume ${targetId}: conversation changed.`);
      if (JSON.stringify(id.launch) !== JSON.stringify(expected.launch))
        return no("launch-unverified", `cannot resume ${targetId}: launch changed.`);
      const conv = isConversationStoppedByOwner(entries,
        { id: e.id, convId: id.convId, ...(e.tmuxSession ? { managedName: e.tmuxSession } : {}) }, opts);
      if (e.stopIntent.revision !== revision || e.restorePolicyRevision !== revision || conv.revision > revision)
        return no("stop-revision-stale", `stop revision ${revision} is stale.`);
      return { entries, result: { ok: true } as const, save: false };
    });
  } catch (err) {
    return { ok: false, code: "registry-unknown", message: (err as Error).message };
  }
}
export type RecordOwnerStopIntentResult = Readonly<{
  opId: string;
  revision: number;
  matchedIds: readonly string[];
  convIds: readonly string[];
  created: boolean;
}>;

export type OwnerStopCheckResult =
  | Readonly<{
      state: "ok";
      stoppedByOwner: boolean;
      revision: number;
      stopIntentState?: OwnerStopEffectState;
      matchedEntryIds: readonly string[];
    }>
  | Readonly<{
      state: "unknown";
      reason: string;
    }>;

/**
 * Normalize a managed session name or short id to a case-insensitive canonical
 * slug (`h2a-K8s`, `h2a-k8s`, `remote-k8s`, `rc-k8s`, `K8s`, `k8s` → `"k8s"`).
 * Used ONLY for convId-less owner stops so `remote-*` and case variants cannot
 * bypass `stopped-by-owner` at restore or click time (`ARCH.md §1 L3.1`).
 */
export function canonicalStopSlug(nameOrId: string | undefined): string | undefined {
  if (typeof nameOrId !== "string") return undefined;
  const trimmed = nameOrId.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = parseManagedSessionName(trimmed);
  if (parsed) return parsed.slug.toLowerCase();
  if (trimmed.startsWith("rc-") && trimmed.length > 3) {
    return trimmed.slice(3).toLowerCase();
  }
  return trimmed.toLowerCase();
}

function entryExactConvId(e: RegistryEntry): string | undefined {
  if (isExactConversationId(e.convId, e.label)) return e.convId;
  if (isExactConversationId(e.stopIntent?.convId, e.label)) return e.stopIntent.convId;
  return undefined;
}

/**
 * Select the active (`endedAt === undefined`) registry row matching the
 * resolved host kind and managed session name for `h2a stop` (`ARCH.md §1 L3.1`).
 * Never returns an ended row or a row from a different host kind so an old
 * terminated homonym with another `convId` can never hijack `recordOwnerStopIntent`.
 */
export function selectActiveStopRow(
  entries: readonly RegistryEntry[],
  resolution: {
    readonly state: "recorded" | "discovered";
    readonly kind: "local-native" | "local-tmux";
    readonly name: string;
  },
  targetSlug?: string,
): RegistryEntry | undefined {
  if (resolution.state === "discovered") return undefined;
  const direct =
    resolution.kind === "local-native"
      ? registryEntriesForNativeTarget(resolution.name, entries)
      : registryEntriesForLocalTmuxTarget(resolution.name, entries);
  const candidates =
    direct.length > 0
      ? direct
      : targetSlug !== undefined
        ? entries.filter(
            (e) =>
              e.kind === resolution.kind &&
              e.endedAt === undefined &&
              (e.tmuxSession === resolution.name ||
                (e.tmuxSession === undefined && e.id === targetSlug)),
          )
        : [];
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  return candidates.slice().sort((a, b) => {
    const aExactManaged = a.tmuxSession === resolution.name ? 1 : 0;
    const bExactManaged = b.tmuxSession === resolution.name ? 1 : 0;
    if (aExactManaged !== bExactManaged) return bExactManaged - aExactManaged;
    const aHasConv = isExactConversationId(a.convId, a.label) ? 1 : 0;
    const bHasConv = isExactConversationId(b.convId, b.label) ? 1 : 0;
    if (aHasConv !== bHasConv) return bHasConv - aHasConv;
    const aTs = Date.parse(a.lastSeenAt ?? a.enrolledAt ?? "") || 0;
    const bTs = Date.parse(b.lastSeenAt ?? b.enrolledAt ?? "") || 0;
    return bTs - aTs;
  })[0];
}

function entryMatchesCanonicalSlugs(
  e: RegistryEntry,
  targetSlugs: ReadonlySet<string>,
): boolean {
  if (targetSlugs.size === 0) return false;
  const candidates = [
    e.tmuxSession,
    isManagedLocalKind(e.kind) ? localSessionName(e.id) : undefined,
    isManagedLocalKind(e.kind) ? e.id : undefined,
    e.label,
  ];
  for (const candidate of candidates) {
    const slug = canonicalStopSlug(candidate);
    if (slug !== undefined && targetSlugs.has(slug)) return true;
  }
  return false;
}

function exactStopTargets(
  entries: readonly RegistryEntry[],
  target: Pick<OwnerStopTarget, "id" | "managedName" | "convId" | "kind">,
  mode: "write" | "read" = "read",
  currentBootId: string | undefined = readBootId(),
): {
  readonly matched: Set<RegistryEntry>;
  readonly convIds: Set<string>;
} {
  const matched = new Set<RegistryEntry>();
  const convIds = new Set<string>();
  const explicitConvId =
    typeof target.convId === "string" && target.convId.length > 0 ? target.convId : undefined;
  if (explicitConvId !== undefined) convIds.add(explicitConvId);

  const parsedManaged =
    target.managedName !== undefined ? parseManagedSessionName(target.managedName) : undefined;
  const shortId = target.id ?? parsedManaged?.slug;

  const targetSlugs = new Set<string>();
  if (mode === "read") {
    for (const raw of [target.managedName, target.id]) {
      const slug = canonicalStopSlug(raw);
      if (slug !== undefined) targetSlugs.add(slug);
    }
  }

  // Step 1: exact identity match — never match a row belonging to a different convId.
  for (const e of entries) {
    const rowConv = entryExactConvId(e);
    if (explicitConvId !== undefined) {
      if (
        e.convId === explicitConvId ||
        e.id === explicitConvId ||
        e.stopIntent?.convId === explicitConvId
      ) {
        matched.add(e);
        if (rowConv !== undefined) convIds.add(rowConv);
        continue;
      }
      if (rowConv !== undefined && rowConv !== explicitConvId) {
        // Different conversation sharing a terminal slug/name: NEVER match.
        continue;
      }
    }
    if (mode === "write") {
      // On write, never match an old ended row or a row from a different host kind
      // purely by terminal name/slug homonymy.
      if (e.endedAt !== undefined) continue;
      if (target.kind !== undefined && e.kind !== target.kind) continue;
    }
    const exactManaged =
      target.managedName !== undefined && e.tmuxSession === target.managedName;
    const exactId =
      target.id !== undefined &&
      (e.id === target.id || (target.managedName === undefined && e.tmuxSession === target.id));
    const exactShortId =
      shortId !== undefined &&
      target.managedName !== undefined &&
      e.id === shortId &&
      (e.tmuxSession === undefined || e.tmuxSession === target.managedName);
    // In read mode, a convId-less stopped entry blocks across `remote-*`/`h2a-*`
    // prefixes and case variants (`h2a-k8s` vs `h2a-K8s`), while stops WITH an
    // exact convId were already strictly filtered above.
    const canonicalConvLessStopMatch =
      mode === "read" &&
      rowConv === undefined &&
      bootAwareStoppedByOwner(e, currentBootId) &&
      entryMatchesCanonicalSlugs(e, targetSlugs);
    if (exactManaged || exactId || exactShortId || canonicalConvLessStopMatch) {
      matched.add(e);
      if (rowConv !== undefined) convIds.add(rowConv);
    }
  }

  // Step 2: link companion rows ONLY by exact conversation id (never by homonymous tmuxSession).
  if (convIds.size > 0) {
    for (const e of entries) {
      if (
        (e.convId !== undefined && convIds.has(e.convId)) ||
        convIds.has(e.id) ||
        (e.stopIntent?.convId !== undefined && convIds.has(e.stopIntent.convId))
      ) {
        matched.add(e);
      }
    }
  }
  return { matched, convIds };
}

function nextPolicyRevision(entries: readonly RegistryEntry[]): number {
  let maxRev = 0;
  for (const e of entries) {
    if (typeof e.restorePolicyRevision === "number" && e.restorePolicyRevision > maxRev) {
      maxRev = e.restorePolicyRevision;
    }
    if (typeof e.stopIntent?.revision === "number" && e.stopIntent.revision > maxRev) {
      maxRev = e.stopIntent.revision;
    }
  }
  return maxRev + 1;
}

/**
 * Durably record a versioned `stopped-by-owner` intent under strict lock BEFORE
 * sending any stop signal (`ARCH.md §1 L3.1`). Creates a durable entry when the
 * target has no existing registry row. Throws on lock, read, or write failure so
 * the caller aborts the stop before signalling.
 */
export function recordOwnerStopIntent(
  target: OwnerStopTarget,
  opts: RegistryOpts & { now?: () => number; opId?: string; currentBootId?: string | undefined } = {},
): RecordOwnerStopIntentResult {
  const path = opts.path ?? resolveRegistryPath();
  const nowIso = new Date((opts.now ?? Date.now)()).toISOString();
  const opId = opts.opId ?? `stop-${randomBytes(8).toString("hex")}`;
  const stopBootId = opts.currentBootId ?? readBootId();
  return withStrictRegistryLock(path, (entries) => {
    const { matched, convIds } = exactStopTargets(entries, target, "write");
    const nativeStop = target.nativeStop;
    const managedName = target.managedName;
    const evidence = nativeStop?.generation && nativeStop.incarnation && managedName &&
      parseManagedSessionName(managedName) && target.kind === "local-native"
      ? { managedName, generation: nativeStop.generation, incarnation: nativeStop.incarnation }
      : undefined;
    const exactNativeRows = evidence === undefined ? [] : entries.filter((e) =>
      e.kind === "local-native" && e.tmuxSession === managedName && e.endedAt === undefined);
    const revision = nextPolicyRevision(entries);
    const primaryConvId =
      (typeof target.convId === "string" && target.convId.length > 0 ? target.convId : undefined) ??
      [...convIds][0];
    const intent: OwnerStopIntent = {
      opId,
      revision,
      state: "pending",
      requestedAt: nowIso,
      updatedAt: nowIso,
      ...(primaryConvId !== undefined ? { convId: primaryConvId } : {}),
      ...(target.reason !== undefined ? { reason: target.reason } : {}),
    };
    let created = false;
    const matchedIds: string[] = [];
    if (matched.size === 0) {
      const parsedManaged =
        target.managedName !== undefined ? parseManagedSessionName(target.managedName) : undefined;
      const baseEntryId =
        target.id ?? parsedManaged?.slug ?? target.managedName ?? primaryConvId;
      if (!baseEntryId) {
        throw new Error("cannot persist owner stop intent without an exact session or conversation identity");
      }
      const entryId = entries.some((e) => e.id === baseEntryId)
        ? `${baseEntryId}-stop-${opId.slice(-6)}`
        : baseEntryId;
      const synthetic: RegistryEntry = {
        id: entryId,
        tool: target.tool ?? "claude",
        kind: target.kind ?? (primaryConvId && !target.managedName ? "local" : "local-native"),
        cwd: target.cwd ?? homedir(),
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
        label: target.label ?? baseEntryId,
        ...(target.managedName !== undefined ? { tmuxSession: target.managedName } : {}),
        ...(primaryConvId !== undefined ? { convId: primaryConvId } : {}),
        restorePolicy: "manual",
        restorePolicyUpdatedAt: nowIso,
        restorePolicyRevision: revision,
        stopIntent: { ...intent, ...(evidence !== undefined ? { nativeStop: evidence } : {}) },
        // The boot the ACTION ran under: `stopPostureFromAnotherBoot` reads it
        // to tell this explicit stop from a restore-plan stamp left by an
        // earlier epoch.
        ...(stopBootId !== undefined ? { bootId: stopBootId } : {}),
      };
      entries.push(synthetic);
      matchedIds.push(synthetic.id);
      created = true;
    } else {
      for (const e of matched) {
        const exactTarget = evidence !== undefined && e.id === target.id && e.kind === "local-native" &&
          e.tmuxSession === managedName && e.endedAt === undefined;
        const verifiedConvId = exactTarget && exactNativeRows.length === 1 &&
          isExactConversationId(e.convId, e.label) && nativeStop?.bindingConvId === e.convId
          ? e.convId
          : undefined;
        const launch = verifiedConvId === undefined ? undefined : nativeOwnerStopLaunch(e);
        e.restorePolicy = "manual";
        e.restorePolicyUpdatedAt = nowIso;
        e.restorePolicyRevision = revision;
        if (stopBootId !== undefined) e.bootId = stopBootId;
        if (primaryConvId !== undefined && !isExactConversationId(e.convId, e.label)) {
          e.convId = primaryConvId;
        }
        if (target.cwd !== undefined && e.cwd === homedir() && target.cwd !== homedir()) {
          e.cwd = target.cwd;
        }
        const rowConv = entryExactConvId(e) ?? primaryConvId;
        e.stopIntent = {
          ...intent,
          ...(rowConv !== undefined ? { convId: rowConv } : {}),
          ...(exactTarget ? {
            nativeStop: {
              ...evidence,
              ...(verifiedConvId !== undefined ? { verifiedConvId } : {}),
              ...(launch !== undefined ? { launch } : {}),
            },
          } : {}),
        };
        matchedIds.push(e.id);
      }
    }
    return {
      entries,
      result: {
        opId,
        revision,
        matchedIds,
        convIds: [...convIds],
        created,
      },
    };
  });
}

/**
 * Record the external outcome (`effect.succeeded`, `effect.failed`, `effect.unknown`,
 * or `effect.reconciled`) for an owner stop intent under strict lock (`ARCH.md §1 L3.1`).
 * Preserves `restorePolicy: "manual"` on succeeded, failed, and unknown outcomes so
 * automatic restore and clicks remain suspended until an explicit named resume succeeds.
 */
export function finalizeOwnerStopIntent(
  target: Pick<OwnerStopTarget, "id" | "managedName" | "convId" | "kind">,
  outcome: {
    opId: string;
    state: Exclude<OwnerStopEffectState, "pending">;
    detail?: string;
    rearmAuto?: boolean;
  },
  opts: RegistryOpts & { now?: () => number; currentBootId?: string | undefined } = {},
): number {
  const path = opts.path ?? resolveRegistryPath();
  const nowIso = new Date((opts.now ?? Date.now)()).toISOString();
  const stopBootId = opts.currentBootId ?? readBootId();
  return withStrictRegistryLock(path, (entries) => {
    const { matched } = exactStopTargets(entries, target, "write");
    for (const e of entries) {
      if (e.stopIntent?.opId === outcome.opId) {
        matched.add(e);
      }
    }
    if (matched.size === 0) {
      return { entries, result: 0, save: false };
    }
    const revision = nextPolicyRevision(entries);
    let updated = 0;
    for (const e of matched) {
      const prevIntent = e.stopIntent;
      if (prevIntent?.opId !== outcome.opId) {
        continue;
      }
      const nextPolicy: RegistryRestorePolicy =
        outcome.state === "effect.reconciled" && outcome.rearmAuto === true ? "auto" : "manual";
      e.restorePolicy = nextPolicy;
      e.restorePolicyUpdatedAt = nowIso;
      e.restorePolicyRevision = revision;
      // The outcome is observed in THIS boot: stamp it so the posture stays
      // authenticated in the epoch that produced it.
      if (stopBootId !== undefined) e.bootId = stopBootId;
      e.stopIntent = {
        opId: prevIntent?.opId ?? outcome.opId,
        revision,
        state: outcome.state,
        requestedAt: prevIntent?.requestedAt ?? nowIso,
        updatedAt: nowIso,
        ...(prevIntent?.convId !== undefined
          ? { convId: prevIntent.convId }
          : isExactConversationId(e.convId, e.label)
            ? { convId: e.convId }
            : {}),
        ...(prevIntent?.reason !== undefined ? { reason: prevIntent.reason } : {}),
        ...(prevIntent?.nativeStop !== undefined ? { nativeStop: prevIntent.nativeStop } : {}),
        ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
      };
      updated += 1;
    }
    return { entries, result: updated };
  });
}

/**
 * Pure exact-identity check over an already-loaded registry entry list: returns
 * true when the exact conversation (or exact managed identity when convId is absent)
 * is currently stopped by the owner.
 */
export function isConversationStoppedByOwner(
  entries: readonly RegistryEntry[],
  target: { convId?: string; id?: string; managedName?: string },
  opts: { readonly currentBootId?: string | undefined } = {},
): { stoppedByOwner: boolean; revision: number; stopIntentState?: OwnerStopEffectState } {
  const currentBootId = opts.currentBootId ?? readBootId();
  const { matched } = exactStopTargets(entries, target, "read", currentBootId);
  let stoppedByOwner = false;
  let revision = 0;
  let stopIntentState: OwnerStopEffectState | undefined;
  for (const e of matched) {
    if (typeof e.restorePolicyRevision === "number" && e.restorePolicyRevision > revision) {
      revision = e.restorePolicyRevision;
    }
    if (typeof e.stopIntent?.revision === "number" && e.stopIntent.revision > revision) {
      revision = e.stopIntent.revision;
    }
    if (bootAwareStoppedByOwner(e, currentBootId)) {
      stoppedByOwner = true;
      if (e.stopIntent?.state !== undefined) {
        if (stopIntentState !== "effect.unknown") {
          stopIntentState = e.stopIntent.state;
        }
      }
    }
  }
  return {
    stoppedByOwner,
    revision,
    ...(stopIntentState !== undefined ? { stopIntentState } : {}),
  };
}

/**
 * Recheck the owner-stop posture and stop revision UNDER THE REGISTRY LOCK
 * immediately before creating a PTY (`ARCH.md §1 L3.1`). Fails closed
 * (`state: "unknown"`) if the lock cannot be taken or the registry is unreadable.
 */
export function checkOwnerStopUnderLock(
  target: {
    convId?: string;
    id?: string;
    managedName?: string;
    expectedRevision?: number;
  },
  opts: RegistryOpts & { readonly waitForLock?: boolean } = {},
): OwnerStopCheckResult {
  const path = opts.path ?? resolveRegistryPath();
  guardRegistryLockPaths(path);
  const alreadyHeld = nativeCreationTurns.has(path);
  const fd = alreadyHeld
    ? undefined
    : opts.waitForLock === false
      ? tryAcquireFileLock(path)
      : acquireFileLock(path);
  if (!alreadyHeld && fd === undefined) {
    return { state: "unknown", reason: "registry-lock-unavailable" };
  }
  try {
    const raw = rawRegistryRead(path);
    if (raw.state === "unknown") {
      return { state: "unknown", reason: raw.reason };
    }
    const entries = raw.rows.filter(isRegistryEntry);
    const currentBootId = opts.bootId ?? readBootId();
    const { matched } = exactStopTargets(entries, target, "read", currentBootId);
    let stoppedByOwner = false;
    let revision = 0;
    let stopIntentState: OwnerStopEffectState | undefined;
    const matchedEntryIds: string[] = [];
    for (const e of matched) {
      matchedEntryIds.push(e.id);
      if (typeof e.restorePolicyRevision === "number" && e.restorePolicyRevision > revision) {
        revision = e.restorePolicyRevision;
      }
      if (typeof e.stopIntent?.revision === "number" && e.stopIntent.revision > revision) {
        revision = e.stopIntent.revision;
      }
      if (bootAwareStoppedByOwner(e, currentBootId)) {
        stoppedByOwner = true;
        if (e.stopIntent?.state !== undefined && stopIntentState !== "effect.unknown") {
          stopIntentState = e.stopIntent.state;
        }
      }
    }
    if (target.expectedRevision !== undefined && revision > target.expectedRevision) {
      // Stop revision advanced since the launch was planned: treat as stale/stopped.
      stoppedByOwner = true;
    }
    return {
      state: "ok",
      stoppedByOwner,
      revision,
      ...(stopIntentState !== undefined ? { stopIntentState } : {}),
      matchedEntryIds,
    };
  } finally {
    if (fd !== undefined) releaseRegistryLockSafely(fd, path);
  }
}

/**
 * Mark an owner-stopped session (`h2a stop`) and any linked rows sharing the
 * exact conversation identity with `restorePolicy: "manual"` (`ARCH.md §1 L3.1`).
 * Creates a durable entry if absent so an unregistered live session cannot be
 * resurrected by restore or clicks. Never spreads across homonymous terminal names
 * belonging to a different conversation.
 */
export function markStoppedByOwner(
  target: OwnerStopTarget,
  opts: RegistryOpts & { now?: () => number; policy?: RegistryRestorePolicy; currentBootId?: string | undefined } = {},
): number {
  const path = opts.path ?? resolveRegistryPath();
  const policy: RegistryRestorePolicy = opts.policy ?? "manual";
  const nowIso = new Date((opts.now ?? Date.now)()).toISOString();
  const stopBootId = opts.currentBootId ?? readBootId();
  return withStrictRegistryLock(path, (entries) => {
    const { matched, convIds } = exactStopTargets(
      entries,
      target,
      policy === "auto" ? "read" : "write",
    );
    const revision = nextPolicyRevision(entries);
    if (matched.size === 0) {
      if (policy !== "manual") {
        return { entries, result: 0, save: false };
      }
      const primaryConvId =
        (typeof target.convId === "string" && target.convId.length > 0 ? target.convId : undefined) ??
        [...convIds][0];
      const parsedManaged =
        target.managedName !== undefined ? parseManagedSessionName(target.managedName) : undefined;
      const baseEntryId =
        target.id ?? parsedManaged?.slug ?? target.managedName ?? primaryConvId;
      if (!baseEntryId) {
        return { entries, result: 0, save: false };
      }
      const opId = `stop-${randomBytes(8).toString("hex")}`;
      const entryId = entries.some((e) => e.id === baseEntryId)
        ? `${baseEntryId}-stop-${opId.slice(-6)}`
        : baseEntryId;
      entries.push({
        id: entryId,
        tool: target.tool ?? "claude",
        kind: target.kind ?? (primaryConvId && !target.managedName ? "local" : "local-native"),
        cwd: target.cwd ?? homedir(),
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
        label: target.label ?? baseEntryId,
        ...(target.managedName !== undefined ? { tmuxSession: target.managedName } : {}),
        ...(primaryConvId !== undefined ? { convId: primaryConvId } : {}),
        restorePolicy: "manual",
        restorePolicyUpdatedAt: nowIso,
        restorePolicyRevision: revision,
        ...(stopBootId !== undefined ? { bootId: stopBootId } : {}),
        stopIntent: {
          opId,
          revision,
          state: "effect.succeeded",
          requestedAt: nowIso,
          updatedAt: nowIso,
          ...(primaryConvId !== undefined ? { convId: primaryConvId } : {}),
          ...(target.reason !== undefined ? { reason: target.reason } : {}),
        },
      });
      return { entries, result: 1 };
    }
    let changed = 0;
    const opId = `stop-${randomBytes(8).toString("hex")}`;
    for (const e of matched) {
      if (
        e.restorePolicy === policy &&
        e.restorePolicyUpdatedAt !== undefined &&
        (policy === "auto" || e.stopIntent !== undefined)
      ) {
        continue;
      }
      e.restorePolicy = policy;
      e.restorePolicyUpdatedAt = nowIso;
      e.restorePolicyRevision = revision;
      if (stopBootId !== undefined) e.bootId = stopBootId;
      if (policy === "manual") {
        e.stopIntent = {
          opId: e.stopIntent?.opId ?? opId,
          revision,
          state: "effect.succeeded",
          requestedAt: e.stopIntent?.requestedAt ?? nowIso,
          updatedAt: nowIso,
          ...(isExactConversationId(e.convId, e.label) ? { convId: e.convId } : {}),
          ...(target.reason !== undefined ? { reason: target.reason } : {}),
        };
      } else if (e.stopIntent !== undefined) {
        e.stopIntent = {
          ...e.stopIntent,
          revision,
          state: "effect.reconciled",
          updatedAt: nowIso,
        };
      }
      changed += 1;
    }
    return changed === 0
      ? { entries, result: 0, save: false }
      : { entries, result: changed };
  });
}

/**
 * Reject an ambiguous row at the one mutation boundary shared by `enroll` and
 * `tryClaimSlot`; JavaScript callers cannot bypass the TypeScript requirement.
 */
function assertEnrollmentClass(input: EnrollInput): void {
  if (input.sessionClass !== "human" && input.sessionClass !== "background") {
    throw new Error("registry enrollment requires sessionClass: human or background");
  }
  if (input.role === "job" && input.sessionClass !== "background") {
    throw new Error("registry job enrollment requires sessionClass: background");
  }
}

/**
 * Upsert `input` into `entries` IN PLACE and return the resulting entry. Pure
 * over the array (no fs); shared by `enroll` (under the lock) and the atomic
 * check-cap-and-enroll helper. The lock is held by the caller.
 */
function applyEnroll(
  entries: RegistryEntry[],
  input: EnrollInput,
): RegistryEntry {
  assertEnrollmentClass(input);
  const now = new Date().toISOString();
  const idx = entries.findIndex((e) => e.id === input.id);
  const prev = idx >= 0 ? entries[idx] : undefined;
  const entry: RegistryEntry = {
    id: input.id,
    tool: input.tool,
    kind: input.kind,
    cwd: input.cwd,
    source: input.source,
    enrolledAt: prev?.enrolledAt ?? now,
    lastSeenAt: now,
  };
  // The row was just observed by THIS process, i.e. in THIS boot: stamp the
  // epoch its `pid` belongs to, so a later reader after a reboot reads it as
  // ended instead of trusting a recycled pid. A remote row's pid is not ours.
  const writerBootId = input.kind === "remote" ? undefined : readBootId();
  if (writerBootId !== undefined) entry.bootId = writerBootId;
  const label = input.label ?? prev?.label;
  if (label !== undefined) entry.label = label;
  const convId = input.convId ?? (input.freshConversation ? undefined : prev?.convId);
  if (convId !== undefined) entry.convId = convId;
  const remoteId = input.remoteId ?? prev?.remoteId;
  if (remoteId !== undefined) entry.remoteId = remoteId;
  const tmuxSession = input.tmuxSession ?? prev?.tmuxSession;
  if (tmuxSession !== undefined) entry.tmuxSession = tmuxSession;
  const pid = input.pid ?? prev?.pid;
  if (pid !== undefined) {
    entry.pid = pid;
    // Stamp the pid's identity on the same write: a bare pid cannot be told
    // apart from a recycled one, and the single-writer guard then has nothing
    // to prove a live AGENT with.
    //
    // ONLY for a pid the caller SUPPLIES. A re-enroll that names no pid (a hook
    // event, a rename) inherits `prev.pid` and must inherit its anchors too: the
    // process behind that pid may be gone, and reading /proc for it NOW would
    // drop the stored start-time (unreadable) while stamping the CURRENT boot —
    // turning "written under another boot, or by a process that is no longer
    // there" into an unprovable row, or into a proof of a recycled pid.
    if (input.pid !== undefined) {
      const startTime = readProcessStartTime(input.pid);
      const bootId = readBootId();
      if (startTime !== undefined) entry.pidStartTime = startTime;
      if (bootId !== undefined) entry.pidBootId = bootId;
    } else {
      const prevStartTime = prev?.pidStartTime;
      const prevBootId = prev?.pidBootId;
      if (prevStartTime !== undefined) entry.pidStartTime = prevStartTime;
      if (prevBootId !== undefined) entry.pidBootId = prevBootId;
    }
  }
  entry.sessionClass = input.sessionClass;
  const delegationOrigin = input.delegationOrigin ?? prev?.delegationOrigin;
  if (delegationOrigin !== undefined) entry.delegationOrigin = delegationOrigin;
  const delegatorInstance = input.delegatorInstance ?? prev?.delegatorInstance;
  if (delegatorInstance !== undefined) entry.delegatorInstance = delegatorInstance;
  const delegatorTmuxSession = input.delegatorTmuxSession ?? prev?.delegatorTmuxSession;
  if (delegatorTmuxSession !== undefined) entry.delegatorTmuxSession = delegatorTmuxSession;
  const role = input.role ?? prev?.role;
  if (role !== undefined) entry.role = role;
  const jobState = input.jobState ?? prev?.jobState;
  if (jobState !== undefined) entry.jobState = jobState;
  const parent = input.parent ?? prev?.parent;
  if (parent !== undefined) entry.parent = parent;
  const task = input.task ?? prev?.task;
  if (task !== undefined) entry.task = task;
  const callbackTo = input.callbackTo ?? prev?.callbackTo;
  if (callbackTo !== undefined) entry.callbackTo = callbackTo;
  const remoteTarget = input.remoteTarget ?? prev?.remoteTarget;
  if (remoteTarget !== undefined) entry.remoteTarget = remoteTarget;
  const headless = input.headless ?? prev?.headless;
  if (headless !== undefined) entry.headless = headless;
  const originCwd = input.originCwd ?? prev?.originCwd;
  if (originCwd !== undefined) entry.originCwd = originCwd;
  const jobScratchpad = input.jobScratchpad ?? prev?.jobScratchpad;
  if (jobScratchpad !== undefined) entry.jobScratchpad = jobScratchpad;
  const explicitCwd = input.explicitCwd ?? prev?.explicitCwd;
  if (explicitCwd !== undefined) entry.explicitCwd = explicitCwd;
  const depthBudget = input.depthBudget ?? prev?.depthBudget;
  if (depthBudget !== undefined) entry.depthBudget = depthBudget;
  const trackWp = input.trackWp ?? prev?.trackWp;
  if (trackWp !== undefined) entry.trackWp = trackWp;
  const throttle = input.throttle ?? prev?.throttle;
  if (throttle !== undefined) entry.throttle = throttle;
  const model = input.model ?? (input.freshConversation && (input.tool === "muse" || input.tool === "claude") ? undefined : prev?.model);
  if (model !== undefined) entry.model = model;
  const effort = input.effort ?? (input.freshConversation && input.tool === "muse" ? undefined : prev?.effort);
  if (effort !== undefined) entry.effort = effort;
  // Consent belongs to one conversation/workspace/tool. A fresh run or a
  // different identity clears the previous id's pin; only a caller-provided
  // choice can carry over to the new conversation.
  const conversationChanged =
    input.freshConversation === true ||
    input.cwd !== prev?.cwd || input.tool !== prev?.tool ||
    (input.convId !== undefined && input.convId !== prev?.convId);
  const gatewayMode = conversationChanged
    ? input.gatewayMode
    : (input.gatewayMode ?? prev?.gatewayMode);
  if (gatewayMode !== undefined) entry.gatewayMode = gatewayMode;
  const gatewayProvenance = conversationChanged
    ? input.gatewayProvenance
    : (input.gatewayProvenance ?? prev?.gatewayProvenance);
  if (gatewayProvenance !== undefined) entry.gatewayProvenance = gatewayProvenance;
  const bare = input.bare ?? prev?.bare;
  if (bare !== undefined) entry.bare = bare;
  if (input.restorePinned !== undefined) {
    entry.restorePinned = input.restorePinned;
  } else if (prev?.restorePinned !== undefined) {
    entry.restorePinned = prev.restorePinned;
  } else {
    entry.restorePinned = shouldPreserveByRestorePin(entry);
  }
  // ARCH.md §1 L3.1: if a new/different conversation reuses the same terminal
  // slug `id`, preserve the previous conversation's durable `stopped-by-owner`
  // posture on a conversation-keyed row so a terminal homonym can NEVER erase
  // or inherit another conversation's owner stop.
  const prevConv = prev && isExactConversationId(prev.convId, prev.label) ? prev.convId : undefined;
  const nextConv = isExactConversationId(entry.convId, entry.label) ? entry.convId : undefined;
  const distinctConversationOverwritesStoppedPrev =
    prev !== undefined &&
    isEntryStoppedByOwner(prev) &&
    conversationChanged &&
    (prevConv !== undefined ? prevConv !== nextConv : input.freshConversation === true);

  if (distinctConversationOverwritesStoppedPrev && prev !== undefined && prevConv !== undefined) {
    const alreadyPreserved = entries.some(
      (other) => other.id !== prev.id && other.convId === prevConv && isEntryStoppedByOwner(other),
    );
    if (!alreadyPreserved) {
      const tombstone: RegistryEntry = {
        ...prev,
        id: prevConv,
        kind: "local",
        endedAt: prev.endedAt ?? now,
      };
      delete tombstone.tmuxSession;
      delete tombstone.pid;
      entries.push(tombstone);
    }
  }

  const inheritPrevPolicy = !distinctConversationOverwritesStoppedPrev;
  const restorePolicy =
    input.restorePolicy ?? (inheritPrevPolicy ? prev?.restorePolicy : undefined);
  if (restorePolicy !== undefined) {
    entry.restorePolicy = restorePolicy;
  }
  const restorePolicyUpdatedAt =
    input.restorePolicy !== undefined
      ? (input.restorePolicyUpdatedAt ?? now)
      : inheritPrevPolicy
        ? prev?.restorePolicyUpdatedAt
        : undefined;
  if (restorePolicyUpdatedAt !== undefined) {
    entry.restorePolicyUpdatedAt = restorePolicyUpdatedAt;
  }
  const prevRevision = inheritPrevPolicy ? prev?.restorePolicyRevision : undefined;
  if (input.restorePolicyRevision !== undefined) {
    entry.restorePolicyRevision = input.restorePolicyRevision;
  } else if (input.restorePolicy !== undefined) {
    entry.restorePolicyRevision = nextPolicyRevision(entries);
  } else if (prevRevision !== undefined) {
    entry.restorePolicyRevision = prevRevision;
  }
  if (input.stopIntent !== undefined) {
    entry.stopIntent = input.stopIntent;
  } else if (input.restorePolicy === "auto" && inheritPrevPolicy && prev?.stopIntent !== undefined) {
    entry.stopIntent = {
      ...prev.stopIntent,
      revision: entry.restorePolicyRevision ?? nextPolicyRevision(entries),
      state: "effect.reconciled",
      updatedAt: now,
    };
  } else if (inheritPrevPolicy && prev?.stopIntent !== undefined) {
    entry.stopIntent = prev.stopIntent;
  }

  if (input.restorePolicy === "auto") {
    // ARCH.md §1 L3.1: explicit named human resume clears prior manual-stop
    // posture ONLY on rows matching the EXACT conversation identity (or a
    // convId-less stop on the same canonical slug) — NEVER on a homonymous
    // terminal/tmuxSession belonging to another conversation.
    const rearmRevision = entry.restorePolicyRevision ?? nextPolicyRevision(entries);
    const entrySlugs = new Set<string>();
    for (const candidate of [
      entry.tmuxSession,
      isManagedLocalKind(entry.kind) ? entry.id : undefined,
      entry.label,
    ]) {
      const slug = canonicalStopSlug(candidate);
      if (slug !== undefined) entrySlugs.add(slug);
    }
    for (const other of entries) {
      if (other.id === entry.id || !isEntryStoppedByOwner(other)) continue;
      const otherConv = entryExactConvId(other);
      const sameConv =
        nextConv !== undefined &&
        (otherConv === nextConv || other.convId === nextConv || other.id === nextConv);
      const sameConvLessSlug =
        otherConv === undefined && entryMatchesCanonicalSlugs(other, entrySlugs);
      if (sameConv || sameConvLessSlug) {
        other.restorePolicy = "auto";
        other.restorePolicyUpdatedAt = now;
        other.restorePolicyRevision = rearmRevision;
        if (other.stopIntent !== undefined) {
          other.stopIntent = {
            ...other.stopIntent,
            revision: rearmRevision,
            state: "effect.reconciled",
            updatedAt: now,
          };
        }
      }
    }
  }
  if (idx >= 0) entries[idx] = entry;
  else entries.push(entry);
  return entry;
}

/**
 * ATOMIC "is there a free slot? → enroll-as-running" (S3 fix). The cap check and
 * the running-enroll happen in ONE locked critical section, so two concurrent
 * `delegate`s can never both see the same free slot and overshoot the cap.
 * `running` counts CURRENT `running` jobs (`role:"job"`); when `running < cap`
 * the `input` is upserted with `jobState:"running"` and the returned entry is
 * non-undefined. When the cap is full, NOTHING is written and `undefined` is
 * returned (the caller enqueues a `pending` entry instead). Exported for tests.
 */
export function tryClaimSlot(
  input: EnrollInput,
  cap: number,
  path: string = resolveRegistryPath(),
): RegistryEntry | undefined {
  return withRegistryLock(path, (entries) => {
    if (cap <= 0) return { entries, result: undefined, save: false };
    // A `throttled` job KEEPS its slot (the rate-limit is account-wide; admitting
    // a replacement just burns the same quota), so it counts toward the cap too.
    const running = entries.filter(
      (e) => e.role === "job" && occupiesSlot(e.jobState ?? "pending"),
    ).length;
    // The job being claimed may already exist as `pending` (delegate enrolled it
    // first); don't double-count it against itself.
    const self = entries.find((e) => e.id === input.id);
    const selfRunning =
      self?.role === "job" && occupiesSlot(self.jobState ?? "pending") ? 1 : 0;
    if (running - selfRunning >= cap) {
      return { entries, result: undefined, save: false };
    }
    const entry = applyEnroll(entries, { ...input, jobState: "running" });
    return { entries, result: entry };
  });
}

/**
 * The legal job lifecycle transitions (P1 keeps it linear; P4 adds the queue's
 * pending→running). A transition not listed here is rejected by `advanceJob`.
 * Pure, exported for tests.
 */
const JOB_TRANSITIONS: Readonly<Record<JobState, ReadonlyArray<JobState>>> = {
  pending: ["running", "failed"],
  // A HEADLESS LOCAL job that finished on a transient rate-limit goes
  // running→throttled (reliability slice 1); it is NOT terminal.
  running: ["throttled", "done", "failed"],
  // The conductor resumes a throttled job (→running) on its backoff schedule, or
  // gives up after the attempt cap (→failed). A reconcile that sees fresh success
  // before the resumed run is re-observed may also settle it →done directly.
  throttled: ["running", "done", "failed"],
  done: [],
  failed: [],
};

export function canTransitionJob(from: JobState, to: JobState): boolean {
  return JOB_TRANSITIONS[from].includes(to);
}

/**
 * Does a job in `state` OCCUPY a concurrency slot? `running` does, and so does
 * `throttled` — a throttled job is mid-flight (it KEEPS its slot rather than
 * letting the conductor admit a replacement that would immediately throttle on
 * the same account-wide limit). `pending`/`done`/`failed` do not. Pure, exported
 * for the cap/admission logic in delegate.ts and its tests.
 */
export function occupiesSlot(state: JobState): boolean {
  return state === "running" || state === "throttled";
}

/**
 * Move a job to `to`, persisting the new state (and stamping endedAt for the
 * terminal states). Returns the updated entry, or undefined when the id is
 * unknown / not a job / the transition is illegal. Reuses the atomic write.
 */
export function advanceJob(
  id: string,
  to: JobState,
  path: string = resolveRegistryPath(),
  closeReason: string = to,
): RegistryEntry | undefined {
  // The lane journal spawns git and appends to disk: collected under the lock, written once it is released.
  let lane: LaneEvent | undefined;
  const advanced = withRegistryLock(path, (entries) => {
    const entry = entries.find((e) => e.id === id);
    if (!entry || entry.role !== "job") {
      return { entries, result: undefined, save: false };
    }
    const from = entry.jobState ?? "pending";
    if (from !== to && !canTransitionJob(from, to)) {
      return { entries, result: undefined, save: false };
    }
    entry.jobState = to;
    entry.lastSeenAt = new Date().toISOString();
    if (to === "done" || to === "failed") {
      entry.endedAt = entry.endedAt ?? entry.lastSeenAt;
      if ((from !== to || closeReason === "reclaimed") && (entry.tmuxSession || entry.remoteId))
        lane = { id, cwd: entry.kind === "remote" ? null : entry.cwd, scope: entry.originCwd,
          conductor: entry.delegatorInstance ?? entry.callbackTo, created_at: entry.enrolledAt, close_reason: closeReason };
    }
    return { entries, result: entry };
  });
  if (lane) recordLane(lane, dirname(path));
  return advanced;
}

/** Live job entries (role "job"), liveness reconciled like any other entry. */
export function listJobs(opts: RegistryOpts = {}): RegistryEntry[] {
  const path = opts.path ?? resolveRegistryPath();
  const read = loadRegistry(path);
  // Unknown read → EMPTY VIEW, deliberately: this list feeds supervision
  // views and job launch planning (acts that only ever START work); no
  // kill/stop keys off it. Callers that must PROVE local absence go through
  // resolveManagedHost, which transports the unknown read as a refusal.
  return read.state === "ok"
    ? read.entries.filter((e) => e.role === "job")
    : [];
}

/** Refresh lastSeenAt. Returns false when the id is unknown. */
export function touchEntry(
  id: string,
  path: string = resolveRegistryPath(),
): boolean {
  return withRegistryLock(path, (entries) => {
    const entry = entries.find((e) => e.id === id);
    if (!entry) return { entries, result: false, save: false };
    entry.lastSeenAt = new Date().toISOString();
    // A touch is an observation from THIS process — unless the row describes a
    // remote process, whose pid and epoch are not ours to vouch for.
    const writerBootId = entry.kind === "remote" ? undefined : readBootId();
    if (writerBootId !== undefined) entry.bootId = writerBootId;
    return { entries, result: true };
  });
}

/** Record the session's end. Returns false when the id is unknown. */
export function markEnded(
  id: string,
  path: string = resolveRegistryPath(),
): boolean {
  let lane: LaneEvent | undefined;
  const ended = withRegistryLock(path, (entries) => {
    const entry = entries.find((e) => e.id === id);
    if (!entry) return { entries, result: false, save: false };
    const now = new Date().toISOString();
    entry.endedAt = now;
    entry.lastSeenAt = now;
    if (entry.tmuxSession) lane = { id: entry.id, cwd: entry.cwd, conductor: entry.delegatorInstance, created_at: entry.enrolledAt, close_reason: "session-ended" };
    return { entries, result: true };
  });
  if (lane) recordLane(lane, dirname(path));
  return ended;
}

function defaultTmuxHasSession(name: string): boolean {
  try {
    // "=" prefix forces an exact session-name match (no prefix matching).
    return (
      spawnSync("tmux", ["has-session", "-t", `=${name}`], {
        env: tmuxSocketEnv(),
        stdio: "ignore",
      }).status === 0
    );
  } catch {
    return false;
  }
}

function defaultNativeSessionLiveness(name: string): true | false | "unknown" {
  try {
    return nativeSessionLiveness(name);
  } catch {
    // The producer already maps its own failures to "unknown"; this belt
    // keeps an unexpected throw from ever reading as death.
    return "unknown";
  }
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The cmdline of a live pid (NUL-separated args joined with spaces), or
 * undefined when it can't be read. Used to detect PID REUSE: after a crash the
 * CLI's pid may be reassigned to an unrelated process, which `kill(pid,0)`
 * still reports as alive. /proc is Linux-only; elsewhere this returns undefined
 * and the caller stays conservative (treats the pid as still ours).
 */
function defaultProcessCmdline(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .replace(/\0/g, " ")
      .trim();
  } catch {
    return undefined;
  }
}

/**
 * Does the process at `pid` look like the `tool` CLI? Reads its cmdline and
 * checks for the tool name. CONSERVATIVE on doubt: if the cmdline can't be read
 * (non-Linux, permissions) we return true (assume it is still ours) so the
 * single-writer guard never DROPS a real writer (which would risk two CLIs
 * corrupting one .jsonl). Only a readable cmdline that clearly isn't the tool
 * (a reused pid) returns false.
 */
function processIsTool(
  pid: number,
  tool: RegistryTool,
  read: (pid: number) => string | undefined,
): boolean {
  const cmd = read(pid);
  if (cmd === undefined) return true; // can't tell → assume still ours
  return cmd.includes(tool);
}

/**
 * Liveness of the AGENT a kind:"local-native" row names (`entry.pid`), as a
 * three-state verdict; "unrecorded" means the row carries no agent pid and the
 * caller must fall back to the pty-HOST probe (see `probeManagedRowLiveness`).
 *
 * The host probe alone is the wrong question: a host that outlived its agent
 * keeps an EMPTY SHELL alive, so "host alive" says nothing about whether a
 * conversation still has a writer — it made a dead native row refuse every
 * `run --resume` while the pid it named did not exist.
 *
 * A recorded pid is DEAD only on positive proof: it no longer exists, or its
 * current start-time differs from the one recorded beside it (a recycled pid is
 * a different process), or the row was written under another boot (nothing
 * survives a reboot). A start-time that cannot be re-read right now proves
 * nothing and yields "unknown" — the caller then keeps the host probe, so a
 * reader without /proc (macOS, tests) never loses a writer it used to see.
 */
export function recordedAgentLiveness(
  e: RegistryEntry,
  opts: LivenessOpts,
): true | false | "unknown" | "unrecorded" {
  if (e.pid === undefined) return "unrecorded";
  // Positive proof of death FIRST: neither of these reads /proc, so a reader
  // that cannot read /proc still refuses nothing it used to refuse.
  // The reader's OWN boot id is the default: no production caller injects one,
  // so requiring `opts.bootId` left this check dead outside tests and a pid
  // inherited from a previous boot was never discarded.
  const currentBootId = opts.bootId ?? readBootId();
  if (e.pidBootId !== undefined && currentBootId !== undefined && e.pidBootId !== currentBootId) {
    return false;
  }
  // Ligne sans ancrage conv-guard (ni pidStartTime ni pidBootId, avant #698) :
  // la mort du seul pid n'est pas une preuve positive — ce pid peut être un
  // numéro périmé jamais prouvé dans cette époque (ligne rafraîchie vers le
  // boot courant par touchEntry, qui timbre bootId sans ré-prouver le pid).
  // La sonde hôte tranche (« unknown », la garde conv-guard reste suspect).
  if (e.pidStartTime === undefined && e.pidBootId === undefined) {
    return "unknown";
  }
  if (!(opts.pidAlive ?? defaultPidAlive)(e.pid)) return false;
  if (e.pidStartTime === undefined) return "unknown";
  const current = (opts.processStartTime ?? readProcessStartTime)(e.pid);
  if (current === undefined) return "unknown";
  return current === e.pidStartTime;
}

/**
 * Liveness:
 *  - local-tmux -> the tmux session exists,
 *  - local      -> pid alive (when recorded) AND not endedAt; without a pid
 *                  (hook-enrolled: the hook's parent pid is a throwaway shell)
 *                  we trust SessionEnd + prune,
 *  - local-native -> the recorded AGENT pid when the row has one (the pty host
 *                  surviving its agent, i.e. an empty shell, proves nothing),
 *                  else the host probe,
 *  - remote     -> always "live" here; the CALLER reconciles against
 *                  listRemoteSessions (the registry cannot probe the cluster).
 */
export function isLive(e: RegistryEntry, opts: LivenessOpts = {}): boolean {
  if (e.endedAt) return false;
  // A row written during ANOTHER boot describes a process that ended at the
  // reboot (or before it). Checked first: every later proof (pid, native
  // session name, tmux pane) is satisfiable by a recycled name or pid. The
  // reader's own boot id is read HERE unless a caller injects one — a default
  // of `undefined` would have made the proof below dead code in production.
  if (writtenByAnotherBoot(e, opts.bootId ?? readBootId())) return false;
  // Pre-rc.16 rows carry neither `bootId` nor `pgidBootId`: a local process
  // cannot survive a reboot, so lastSeenAt predating system boot proves death
  // for `local-native` and `local-tmux` too (not only `local`).
  if (e.kind !== "remote" && !isWellFormedBootId(e.bootId) && !isWellFormedBootId(e.pgidBootId)) {
    const bootMs = opts.bootTimeMs ?? defaultBootTimeMs();
    if (bootMs !== undefined && bootMs > 0 && Date.parse(e.lastSeenAt) < bootMs) return false;
  }
  if (e.kind === "local-native") {
    const agent = recordedAgentLiveness(e, opts);
    if (agent === true) return true;
    if (agent === false) return false;
    const liveness = opts.nativeSessionLiveness ?? defaultNativeSessionLiveness;
    // "unknown" deliberately counts as possibly-live here (`!== false`):
    // isLive feeds views AND prune — erasing the host pin of an unprovable
    // session would re-route later destructive acts (F2). Only a POSITIVE
    // "false" reads as death.
    return (e.tmuxSession
      ? [e.tmuxSession]
      : managedSessionCandidates(e.id)
    ).some((name) => liveness(name) !== false);
  }
  if (e.kind === "local-tmux") {
    const has = opts.tmuxHasSession ?? defaultTmuxHasSession;
    return (e.tmuxSession
      ? [e.tmuxSession]
      : managedSessionCandidates(e.id)
    ).some((name) => has(name));
  }
  if (e.kind === "local") {
    // A process cannot survive a reboot: an entry last seen BEFORE the machine
    // booted is dead, whether or not it carries a pid.
    const bootMs = opts.bootTimeMs ?? defaultBootTimeMs();
    if (bootMs !== undefined && bootMs > 0 && Date.parse(e.lastSeenAt) < bootMs) return false;
    // No pid (the claude SessionStart hook can't reliably capture claude's pid):
    // unverifiable. Treat as live here, but convOwners demotes a no-pid local
    // entry to a SUSPECT (warn), not a hard block — so a stale hook entry left
    // by a crash never refuses a relaunch.
    if (e.pid === undefined) return true;
    if (!(opts.pidAlive ?? defaultPidAlive)(e.pid)) return false;
    // pid alive — but is it STILL our CLI? After a crash the dead CLI's pid can
    // be reassigned to an unrelated process that kill(pid,0) reports as alive;
    // verify the process identity to avoid a false live-writer.
    return processIsTool(
      e.pid,
      e.tool,
      opts.processCmdline ?? defaultProcessCmdline,
    );
  }
  return true;
}

/** Entries considered live right now (see isLive for the per-kind rules). */
export function listLive(opts: RegistryOpts = {}): RegistryEntry[] {
  const path = opts.path ?? resolveRegistryPath();
  const read = loadRegistry(path);
  // Unknown read → EMPTY VIEW: `ls`-style projections degrade to showing no
  // registry rows (the status bar has its own UNKNOWN rendering via
  // loadRegistryWithDiagnostics). Guards that must prove the ABSENCE of a
  // writer must not consume this list — convOwners reads the registry itself
  // and refuses on an unknown read.
  return read.state === "ok" ? read.entries.filter((e) => isLive(e, opts)) : [];
}

/**
 * Drop DEAD entries whose last activity (endedAt, else lastSeenAt) is older
 * than maxAgeHours. Live entries always stay; recently-dead ones stay too so
 * `restore` can still resume them after a reboot via the scan fallback.
 * Returns the number of removed entries.
 *
 * RECONCILIATION DECISION (2026-08, #199 rebase — restore-pin x FILE-level
 * unknown; architect to re-measure): `shouldPreserveByRestorePin` never
 * observes `loadRegistry()`'s 3-state read directly — it runs INSIDE
 * `withRegistryLock`, over the already-validated `entries` array only. Two
 * unprovable cases both resolve CONSERVATIVE-PRESERVE by construction,
 * neither newly added here:
 *  - whole-FILE unknown (corrupt/unreadable registry.json):
 *    `withRegistryLock`'s own raw read flattens to `[]` for its write-path
 *    contract, so `kept.length === entries.length` (0 === 0) and this prune
 *    is a NO-OP (`save:false`, see below) — nothing is read, so nothing a
 *    restore pin could have kept is ever written over or lost.
 *  - a single restore-pinned row that fails `isRegistryEntry` (per-row
 *    unreadable, PART A): it never reaches `entries` here at all (excluded
 *    before this callback runs), but `withRegistryLock`/`saveRegistry`
 *    re-append every such raw row VERBATIM on every write (sol-2) —
 *    `shouldPreserveByRestorePin` cannot prune what it never sees, and the
 *    row survives regardless of what this function decides.
 * Neither case is exercised through an explicit `state:"unknown"` branch
 * here (there isn't one to write) — REPORTED, not silently assumed settled.
 */
export function prune(maxAgeHours: number, opts: RegistryOpts = {}): number {
  const path = opts.path ?? resolveRegistryPath();
  const cutoff = Date.now() - maxAgeHours * 3600 * 1000;
  return withRegistryLock(path, (entries) => {
    const kept = entries.filter((e) => {
      if (isLive(e, opts)) return true;
      if (isEntryStoppedByOwner(e)) return true;
      if (shouldPreserveByRestorePin(e)) return true;
      const last = Date.parse(e.endedAt ?? e.lastSeenAt);
      return Number.isFinite(last) && last >= cutoff;
    });
    if (kept.length === entries.length)
      return { entries, result: 0, save: false };
    return { entries: kept, result: entries.length - kept.length };
  });
}

/** Map a CLI profile name to a registry tool (undefined for shell/opencode/…). */
export function coerceRegistryTool(profile: string): RegistryTool | undefined {
  switch (profile) {
    case "claude":
    case "claude-code":
      return "claude";
    case "codex":
      return "codex";
    case "agy":
    case "antigravity":
      return "agy";
    case "muse":
    case "muse-code":
      return "muse";
    case "vibe":
    case "mistral-vibe":
      return "vibe";
    default:
      return undefined;
  }
}

/**
 * Auto-enrolment after `remote run` started a local tmux session. Best-effort
 * plumbing: never throws (a registry hiccup must not break the run).
 */
export function enrollFromRun(args: {
  model?: string; effort?: string;
  profile: string;
  slug: string;
  tmuxSession: string;
  /**
   * Which local host ACTUALLY runs the session terminal. REQUIRED: the write
   * boundary refuses to guess — an implicit "local-tmux" default mislabeled
   * native sessions and re-routed later destructive acts (F2 family). A
   * missing row is recoverable by discovery; a wrongly-hosted row is not.
   */
  hostKind: "local-tmux" | "local-native";
  /** Pane pid observed by the structured launcher, if available. */
  pid?: number;
  cwd: string;
  convId?: string;
  gatewayMode?: "gateway" | "direct";
  gatewayProvenance?: "explicit";
  bare?: boolean;
  sessionClass: RegistrySessionClass;
  delegationOrigin?: DelegationOrigin;
  delegatorInstance?: string;
  delegatorTmuxSession?: string;
  /**
   * ARCH.md §1 L3.1: ONLY an explicit human named Resume after successful
   * admission may rearm `restorePolicy: "auto"`. Ordinary `enrollFromRun` calls
   * NEVER clear a durable `stopped-by-owner` posture.
   */
  rearmRestorePolicy?: boolean;
  /** Optional explicit registry file path (primarily for isolated tests). */
  registryPath?: string;
}): void {
  const tool = coerceRegistryTool(args.profile);
  // Runtime twin of the required-parameter type: an untyped caller that omits
  // the host gets NO row rather than a row on a guessed host. Never default.
  if (args.hostKind !== "local-tmux" && args.hostKind !== "local-native") {
    process.stderr.write(
      `[h2a] registry enrolment refused for ${args.slug}: caller did not name the terminal host\n`,
    );
    return;
  }
  try {
    recordLane({ id: args.slug, cwd: args.cwd, conductor: args.delegatorInstance }, dirname(args.registryPath ?? resolveRegistryPath()));
    if (!tool) return; // shell/opencode/… sessions stay tmux-only
    enroll({
      id: args.slug,
      tool,
      kind: args.hostKind,
      cwd: args.cwd,
      source: "run",
      label: args.slug,
      freshConversation: args.convId === undefined,
      ...(args.model ? { model: args.model } : {}), ...(args.effort ? { effort: args.effort } : {}),
      tmuxSession: args.tmuxSession,
      sessionClass: args.sessionClass,
      ...(args.pid !== undefined ? { pid: args.pid } : {}),
      ...(args.delegationOrigin !== undefined
        ? { delegationOrigin: args.delegationOrigin }
        : {}),
      ...(args.delegatorInstance !== undefined
        ? { delegatorInstance: args.delegatorInstance }
        : {}),
      ...(args.delegatorTmuxSession !== undefined
        ? { delegatorTmuxSession: args.delegatorTmuxSession }
        : {}),
      ...(args.convId !== undefined ? { convId: args.convId } : {}),
      ...(args.gatewayMode !== undefined ? { gatewayMode: args.gatewayMode } : {}),
      ...(args.gatewayProvenance !== undefined
        ? { gatewayProvenance: args.gatewayProvenance }
        : {}),
      ...(args.bare !== undefined ? { bare: args.bare } : {}),
      ...(args.rearmRestorePolicy === true ? { restorePolicy: "auto" as const } : {}),
    }, args.registryPath);
  } catch {
    // best-effort: the tmux session is up regardless
  }
}

export type LocalLsRow = {
  slug: string;
  /** Exact managed tmux name when this row came from a live tmux session. */
  tmuxSession?: string;
  profile: string;
  state: "attached" | "detached" | "live";
  path: string;
  /** "registry" = enrolled (reliable cwd/convId); "guess" = tmux-only. */
  badge: "registry" | "guess";
  /** custom display name set via `remote rename`, shown in PROJECT column */
  displayName?: string;
};

/** Pure join used by `listLocalForLs` and its compatibility tests. */
export function localLsRows(
  sessions: readonly LocalSession[],
  live: readonly RegistryEntry[],
): LocalLsRow[] {
  const rows: LocalLsRow[] = [];
  const matched = new Set<string>();
  for (const s of sessions) {
    const explicit = live.find((e) => e.tmuxSession === s.name);
    const historical = live.filter(
      (e) =>
        e.kind === "local-tmux" &&
        e.tmuxSession === undefined &&
        e.id === s.slug,
    );
    const entry =
      explicit ??
      (historical.length === 1 &&
      sessions.filter((candidate) => candidate.slug === s.slug).length === 1
        ? historical[0]
        : undefined);
    if (entry) matched.add(entry.id);
    rows.push({
      slug: s.slug,
      tmuxSession: s.name,
      profile: s.profile,
      state: s.attached ? "attached" : "detached",
      path: s.path,
      badge: entry ? "registry" : "guess",
      ...(s.displayName !== undefined ? { displayName: s.displayName } : {}),
    });
  }
  // Only surface local-tmux entries that were NOT matched above — these are
  // orphaned registry records for tmux sessions remote itself created.
  // kind:"local" entries are Claude Code conversation sessions (UUID ids,
  // no tmuxSession) — they are internal CC state, not user-facing sessions.
  for (const e of live) {
    if (!isManagedLocalKind(e.kind) || matched.has(e.id)) continue;
    // A historical record without an exact tmux name cannot authoritatively
    // claim either member of a live h2a-/remote- collision. It already remains
    // visible as two tmux rows above; adding it here would invent a third,
    // registry-only session for the same ambiguous slug.
    if (
      e.tmuxSession === undefined &&
      sessions.filter((session) => session.slug === e.id).length > 1
    ) {
      continue;
    }
    rows.push({
      slug: e.label ?? e.id.slice(0, 12),
      ...(e.tmuxSession !== undefined ? { tmuxSession: e.tmuxSession } : {}),
      profile: e.tool,
      state: "live",
      path: e.cwd,
      badge: "registry",
    });
  }
  return rows;
}

/**
 * LOCAL rows for `remote ls`: live tmux sessions joined with the registry
 * ([registry] vs [guess] badge), plus live registry-only sessions (e.g. a
 * hook-enrolled claude running in a plain terminal). Dead registry entries are
 * pruned on the way (layout maxAgeHours).
 */
export function listLocalForLs(opts: RegistryOpts = {}): LocalLsRow[] {
  const path = opts.path ?? resolveRegistryPath();
  try {
    prune(getLayoutConfig().maxAgeHours, { ...opts, path });
  } catch {
    // a config/registry hiccup must not break `remote ls`
  }
  const live = listLive({ ...opts, path });
  const sessions = listLocalSessions();
  return localLsRows(sessions, live);
}

/**
 * Resolve a LOCAL session (kind:"local-tmux") recorded in the registry by
 * slug/id, custom label, or full tmux session name, regardless of current tmux
 * liveness. Historical rows without a persisted tmux name retain both prefix
 * candidates so callers can refuse an unsafe bare-slug choice.
 *
 * Why not tmux-only: `attach` used to decide local-vs-remote purely from a live
 * `tmux list-sessions` (findLocalSession). A transient tmux miss right after
 * `remote run` then mis-routed a purely LOCAL session to a k8s Pod
 * (`kubectl exec … session-<name>` → NotFound → reconnect loop) whenever a
 * tunnel is configured. `remote ls` already trusts the durable registry record;
 * this lets `attach` be just as reliable. Pure over the passed entries — the
 * caller supplies `loadRegistry()`, so it stays trivially testable.
 */
export type LocalTmuxSessionResolution =
  | { kind: "found"; name: string }
  | { kind: "ambiguous"; names: string[] }
  | { kind: "missing" };

/**
 * Resolve a registry-backed local tmux target without manufacturing a legacy
 * name for historical rows that did not persist `tmuxSession`.
 */
export function resolveLocalTmuxSessionForName(
  target: string,
  entries: readonly RegistryEntry[],
): LocalTmuxSessionResolution {
  const requested = parseManagedSessionName(target);
  const matches = entries.filter(
    (e) => {
      if (e.role !== undefined || !isManagedLocalKind(e.kind) || e.endedAt) {
        return false;
      }
      // A full managed name is an exact selector, never a slug/label alias.
      // In particular an historical id that happens to start with `h2a-`
      // must not redirect `h2a-x` to some different persisted session.
      if (requested) {
        return (
          e.tmuxSession === target ||
          (e.tmuxSession === undefined && requested.slug === e.id)
        );
      }
      return e.id === target || e.label === target || e.tmuxSession === target;
    },
  );
  const ids = new Set(matches.map((e) => e.id));
  if (ids.size !== 1) {
    if (ids.size === 0) return { kind: "missing" };
    return {
      kind: "ambiguous",
      names: matches
        .flatMap((entry) =>
          entry.tmuxSession
            ? [entry.tmuxSession]
            : managedSessionCandidates(entry.id),
        )
        .sort(),
    };
  }
  const chosen = matches
    .slice()
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))[0]!;
  if (chosen.tmuxSession) return { kind: "found", name: chosen.tmuxSession };
  if (requested) return { kind: "found", name: target };
  return { kind: "ambiguous", names: managedSessionCandidates(chosen.id) };
}

/**
 * Compatibility helper for callers that only need a uniquely known local
 * target. New command wiring should inspect `resolveLocalTmuxSessionForName`
 * so it can report prefix collisions instead of falling through remotely.
 */
export function localTmuxSessionForName(
  target: string,
  entries: readonly RegistryEntry[],
): string | undefined {
  const resolution = resolveLocalTmuxSessionForName(target, entries);
  return resolution.kind === "found" ? resolution.name : undefined;
}

/**
 * DEDICATED resolver for `kind:"local-native"` registry entries — the native
 * twin of the local-tmux target filter in index.ts. That filter stays
 * tmux-scoped on purpose: its second caller iterates LIVE tmux sessions by
 * name inside the destructive relaunch planner, where a broadened match would
 * be a category error. The two resolvers coexist so neither lies about its
 * name.
 *
 * A native entry's PERSISTED identity, as measured on every native write path
 * (`enroll` in startJob and `enrollFromRun` on run/resume/relaunch): `id` and
 * `label` carry the slug, and `tmuxSession` — despite its tmux-era name —
 * carries the native host session name `localSessionName(slug)`, the
 * h2a-<slug> naming contract shared across hosts (native-host.ts). Historical
 * rows without a persisted session name fall back to the managed-name
 * candidates of their id, exactly like `isLive`.
 *
 * NO liveness input exists here by construction: which host a recorded
 * session belongs to is decided by its persisted kind alone — a dead native
 * session stays native. Whether an ACT on it can proceed is the caller's
 * separate liveness gate.
 * (0 local-native entries in the fleet registry as of 2026-08-08; this
 * resolver prepares the re-use paths for the sessions #178 will produce.)
 */
export function registryEntriesForNativeTarget(
  target: string,
  // No default read: the caller owns the registry READ STATE (an unknown
  // read must refuse upstream, never flatten into "no rows" here).
  entries: readonly RegistryEntry[],
): RegistryEntry[] {
  return registryEntriesForManagedKind("local-native", target, entries);
}

/**
 * The SAME exact-identity filter scoped to persisted `kind:"local-tmux"` rows.
 * It exists so host resolution can consult BOTH persisted kinds symmetrically
 * (`resolveManagedHost`): recognizing only one kind before falling back to a
 * probe was the measured F2 defect — a persisted tmux row plus a homonymous
 * live native process re-routed destructive acts to the wrong host.
 * (The broader index.ts local-tmux target filter stays separate on purpose:
 * it also matches LIVE tmux state for the relaunch planner.)
 */
export function registryEntriesForLocalTmuxTarget(
  target: string,
  // No default read: the caller owns the registry READ STATE (an unknown
  // read must refuse upstream, never flatten into "no rows" here).
  entries: readonly RegistryEntry[],
): RegistryEntry[] {
  return registryEntriesForManagedKind("local-tmux", target, entries);
}

function registryEntriesForManagedKind(
  kind: "local-native" | "local-tmux",
  target: string,
  entries: readonly RegistryEntry[],
): RegistryEntry[] {
  const requested = parseManagedSessionName(target);
  const candidates = requested ? [target] : managedSessionCandidates(target);
  return entries.filter((e) => {
    if (e.kind !== kind) return false;
    // A positively-ENDED session no longer pins a host: only current rows
    // take part in host resolution (mirrors isLive's endedAt short-circuit).
    if (e.endedAt !== undefined) return false;
    // A full managed name is an exact selector, never a slug/label alias
    // (same rule as the tmux filter and resolveLocalTmuxSessionForName).
    if (requested) {
      return (
        e.tmuxSession === target ||
        (e.tmuxSession === undefined && e.id === requested.slug)
      );
    }
    return (
      e.id === target ||
      e.label === target ||
      (e.tmuxSession !== undefined && candidates.includes(e.tmuxSession))
    );
  });
}

/**
 * Three-state host probe result. "unknown" is a PROBE FAILURE — it is never
 * proof of death, and destructive callers must fail closed on it.
 */
export type ManagedHostProbeResult = "live" | "dead" | "unknown";

/** Native probe: an op failure is UNKNOWN, never dead (producer is 3-state). */
export function probeNativeSession(name: string): ManagedHostProbeResult {
  try {
    const alive = nativeSessionLiveness(name);
    if (alive === true) return "live";
    if (alive === false) return "dead";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Tmux probe. No tmux binary/server means no tmux session CAN exist (a tmux
 * session cannot outlive its server), so that is provable death — only a
 * spawn-level failure of an installed tmux is UNKNOWN.
 */
export function probeTmuxSession(name: string): ManagedHostProbeResult {
  if (!tmuxAvailable()) return "dead";
  try {
    // "=" prefix forces an exact session-name match (no prefix matching).
    const r = spawnSync("tmux", ["has-session", "-t", `=${name}`], {
        env: tmuxSocketEnv(),
      stdio: "ignore",
    });
    if (r.error) return "unknown";
    return r.status === 0 ? "live" : "dead";
  } catch {
    return "unknown";
  }
}

/**
 * Liveness of a MANAGED local row (kind "local-tmux" | "local-native"), for the
 * `run --resume` self-heal of conflicting pinned-launch rows: same 3-state
 * vocabulary and same name-derivation rule as `isLive` (tmuxSession when
 * recorded, else the managed candidates of the id). "unknown" is a PROBE
 * FAILURE, never proof of death — a row whose session cannot be proven dead
 * must never be pruned (fail closed). A positively-ENDED row (endedAt) is
 * provably dead without a probe. Probes are injectable so tests stay
 * deterministic (no tmux/native host needed).
 *
 * A kind:"local-native" row that PROVES something about its recorded agent pid
 * is answered by that pid (see `recordedAgentLiveness`) and never by the pty
 * HOST probe: the host outliving its agent (an empty shell) is not a writer.
 * Rows with no agent pid — legacy, or a synthetic stop-intent row — and rows
 * whose pid cannot be re-read keep the host probe.
 */
export function probeManagedRowLiveness(
  entry: RegistryEntry,
  probes: {
    readonly native?: (name: string) => ManagedHostProbeResult;
    readonly tmux?: (name: string) => ManagedHostProbeResult;
  } & Pick<LivenessOpts, "pidAlive" | "processStartTime" | "bootId"> = {},
): ManagedHostProbeResult {
  if (!isManagedLocalKind(entry.kind)) return "unknown";
  if (entry.endedAt !== undefined) return "dead";
  if (entry.kind === "local-native") {
    const agent = recordedAgentLiveness(entry, probes);
    if (agent === true) return "live";
    if (agent === false) return "dead";
  }
  const names = entry.tmuxSession !== undefined
    ? [entry.tmuxSession]
    : managedSessionCandidates(entry.id);
  if (names.length === 0) return "unknown";
  const probe = entry.kind === "local-native"
    ? (probes.native ?? probeNativeSession)
    : (probes.tmux ?? probeTmuxSession);
  let sawUnknown = false;
  for (const name of names) {
    const result = probe(name);
    if (result === "live") return "live";
    if (result === "unknown") sawUnknown = true;
  }
  return sawUnknown ? "unknown" : "dead";
}

/**
 * Symmetric managed-host resolution for acts on a local session
 * (attach/stop/resume, and restore consumes the same result).
 *
 * Rules (the F1/F2 remedy):
 *  1. The exact managed identity is matched against BOTH persisted kinds.
 *  2. Exactly one persisted kind wins for acts on the existing process,
 *     REGARDLESS of the other host's liveness — liveness gates whether the
 *     act can run, never which host serves it.
 *  3. Persisted rows of both kinds for one identity are AMBIGUOUS and the
 *     caller must fail closed.
 *  4. Only when no persisted row exists may probes DISCOVER a host (a live
 *     session whose registry row was lost). Exactly one positive probe wins;
 *     two positives are ambiguous; a probe failure makes the resolution
 *     UNKNOWN (fail closed), never "dead on that host".
 */
export type ManagedHostResolution =
  | {
      readonly state: "recorded";
      readonly kind: "local-native" | "local-tmux";
      readonly name: string;
    }
  | {
      readonly state: "discovered";
      readonly kind: "local-native" | "local-tmux";
      readonly name: string;
    }
  | {
      readonly state: "ambiguous";
      readonly candidates: ReadonlyArray<"local-native" | "local-tmux">;
    }
  | { readonly state: "missing" }
  | { readonly state: "unknown"; readonly reason: string };

function isRegistryReadResult(
  value: readonly RegistryEntry[] | RegistryReadResult,
): value is RegistryReadResult {
  return !Array.isArray(value);
}

export function resolveManagedHost(
  target: string,
  entries: readonly RegistryEntry[] | RegistryReadResult = loadRegistry(),
  probes: {
    readonly native?: (name: string) => ManagedHostProbeResult;
    readonly tmux?: (name: string) => ManagedHostProbeResult;
  } = {},
): ManagedHostResolution {
  // The registry READ STATE is part of the resolution (F2): an unreadable
  // registry means the persisted host cannot be proven — transported as
  // "unknown" so every destructive caller refuses instead of treating the
  // unprovable rows as absent and probing/guessing a host.
  const read: RegistryReadResult = isRegistryReadResult(entries)
    ? entries
    // A plain-array caller carries NO unreadable-row information (it never
    // had a snapshot to draw one from) — `unreadable:[]` here is a neutral
    // "none known", not a claim that none exist. Callers that hold a real
    // `loadRegistry()` snapshot MUST pass it whole (not `.entries`) for the
    // per-identity poison check below to see the unreadable rows at all.
    : { state: "ok", entries: [...entries], unreadable: [] };
  if (read.state === "unknown") {
    return {
      state: "unknown",
      reason: `registry read failed: ${read.reason}`,
    };
  }
  // A2 (PART A — resolver per-identity unreadable check, sol-2): for target
  // identity X, ask "is there an unreadable row that COULD be X?" — a
  // same-name/same-form TWIN — never "are there any unreadable rows at all?".
  // A hit poisons the resolution for X ONLY; every OTHER identity in this
  // same registry stays fully resolvable. This runs BEFORE the recorded/
  // discovered/missing branches below (A3 — the kill must not precede the
  // check): a valid row for X plus an unreadable twin of X must never reach
  // "recorded" and hand a caller a name to kill.
  const unreadableForTarget = unreadableRowsForTarget(target, read.unreadable);
  if (unreadableForTarget.length > 0) {
    const ids = unreadableForTarget
      .map((row) => (typeof row.id === "string" ? row.id : "<no id>"))
      .join(", ");
    return {
      state: "unknown",
      reason: `unreadable registry row(s) for this identity (row id: ${ids})`,
    };
  }
  const rows = read.entries;
  const nativeRows = registryEntriesForNativeTarget(target, rows);
  const tmuxRows = registryEntriesForLocalTmuxTarget(target, rows);
  const exactName = (rows: readonly RegistryEntry[]): string =>
    rows[0]?.tmuxSession ??
    (parseManagedSessionName(target)
      ? target
      : localSessionName(rows[0]?.id ?? target));
  if (nativeRows.length > 0 && tmuxRows.length > 0) {
    return { state: "ambiguous", candidates: ["local-native", "local-tmux"] };
  }
  if (nativeRows.length > 0) {
    return { state: "recorded", kind: "local-native", name: exactName(nativeRows) };
  }
  if (tmuxRows.length > 0) {
    return { state: "recorded", kind: "local-tmux", name: exactName(tmuxRows) };
  }
  // Discovery: probes may only run when NO persisted row exists.
  const probedName = parseManagedSessionName(target)
    ? target
    : localSessionName(target);
  const native = (probes.native ?? probeNativeSession)(probedName);
  const tmux = (probes.tmux ?? probeTmuxSession)(probedName);
  if (native === "unknown" || tmux === "unknown") {
    const failed = [
      ...(native === "unknown" ? ["native"] : []),
      ...(tmux === "unknown" ? ["tmux"] : []),
    ].join("+");
    return {
      state: "unknown",
      reason: `${failed} host probe failed for ${probedName}`,
    };
  }
  if (native === "live" && tmux === "live") {
    return { state: "ambiguous", candidates: ["local-native", "local-tmux"] };
  }
  if (native === "live") {
    return { state: "discovered", kind: "local-native", name: probedName };
  }
  if (tmux === "live") {
    return { state: "discovered", kind: "local-tmux", name: probedName };
  }
  return { state: "missing" };
}

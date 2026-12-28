import type { MouseEncoding, MouseTrackingMode } from "@sentropic/cluster-mesh/workstation/terminal";
import { paneLaneIdentifiers } from "../pane-core/sessions.js";
import { PANE_WEBJOB_SWEEP_INTERVAL_MS, PaneWebjobSweeper, formatSubcontractedRow, isWebjobOrigin, webLaneLines, webjobMappedState } from "./right-panel-webjobs.js";
import { foldWebjobs } from "../subcontractors/webjobs-fold.js";
import { projectWebLanes } from "../subcontractors/webjobs-lanes.js";
import type { PaneWebjobRefresher, PaneWebjobSweep } from "./right-panel-webjobs.js";
import {
  DEFAULT_PANEL_SIDE,
  formatPortfolioDisplayTitle,
  sortLayoutGroups,
  type H2aGroupManager,
  type PanelSide,
} from "../config.js";
import {
  PANEL_MIN_CHILD_COLS,
  PANEL_MIN_ROWS,
  PANEL_STRIP_COLS,
  childColToOuterCol,
  computePanelGeometry,
  freedPanelColumnSpan,
  isOuterColInChild,
  isOuterColInPanel,
  outerColToChildCol,
  translateCursorReportForChild,
  type PanelGeometry,
  type PanelGeometryInput,
} from "./panel-geometry.js";

export { PANE_WEBJOB_SWEEP_INTERVAL_MS };
export type { PaneWebjobRefresher, PaneWebjobSweep } from "./right-panel-webjobs.js";

export {
  PANEL_MIN_CHILD_COLS,
  PANEL_MIN_ROWS,
  PANEL_STRIP_COLS,
  childColToOuterCol,
  computePanelGeometry,
  freedPanelColumnSpan,
  isOuterColInChild,
  isOuterColInPanel,
  outerColToChildCol,
  translateCursorReportForChild,
  type PanelGeometry,
  type PanelGeometryInput,
  type PanelSide,
};

/**
 * Native side panel (L0 + L0.5a live selector + L0.5b containment/mouse + L4 left/right geometry).
 * Reserved columns mirror the bottom status bar's reserved row: the child PTY is
 * resized to the remaining columns and the panel paints inside the reserved strip.
 * Everything in `h2a attach` is behind a default-OFF flag; with the flag off
 * nothing is constructed and attach behaviour is byte-identical to before.
 */

import {
  PanelInputParser,
  type PanelInputEvent,
  type ParsedSgrMouseEvent,
} from "./panel-input.js";

export type RightPanelBarMarkerState = Readonly<{
  enabled: boolean;
  lit: boolean;
  degraded?: boolean;
  /** Dock side (`"left"` default per ARCH.md §2/§3 L4). */
  side?: PanelSide;
}>;

/** Format the visible bottom-bar toggle marker (`▸▸`, `▸▸*`, or `▸▸?`) when enabled (`PANEL §4.4`, r2 :462). */
export function formatRightPanelBarMarker(
  marker: RightPanelBarMarkerState | undefined,
): string | undefined {
  if (!marker?.enabled) return undefined;
  if (marker.degraded) return "▸▸?";
  return marker.lit ? "▸▸*" : "▸▸";
}

/**
 * Single source of truth for the clickable hit-test span of the bottom-bar
 * panel toggle marker (`ARCH.md §3 L4`): 1-based inclusive columns
 * `[startCol, endCol]` matching the exact rendered token ` ${token} ` at the
 * configured edge (`left` or `right`).
 */
export function rightPanelStatusBarHitSpan(
  totalCols: number,
  marker: RightPanelBarMarkerState | undefined,
  side?: PanelSide,
): { readonly startCol: number; readonly endCol: number } | undefined {
  const token = formatRightPanelBarMarker(marker);
  if (!token || totalCols <= 0) return undefined;
  const safeCols = Math.max(1, Math.trunc(totalCols));
  const effectiveSide: PanelSide = side ?? marker?.side ?? DEFAULT_PANEL_SIDE;
  // Every character in ` ▸▸ `, ` ▸▸* `, ` ▸▸? ` is 1 display column.
  const width = [...` ${token} `].length;
  if (effectiveSide === "left") {
    return { startCol: 1, endCol: Math.min(safeCols, width) };
  }
  const startCol = Math.max(1, safeCols - width + 1);
  return { startCol, endCol: safeCols };
}

/**
 * End of a drag gesture that enabled button-motion reporting: terminals keep
 * ONE mouse tracking mode (VTE, xterm.js, xterm), so `?1002l` alone turns all
 * reporting off; the h2a-owned click reporting (?1000h) is put back at once.
 */
export const GESTURE_MOTION_END = "\x1b[?1002l\x1b[?1000h";

export const RIGHT_PANEL_TOGGLE_SEQUENCE = "\x1b[24~"; // F12 as VTE sends it
export const RIGHT_PANEL_DEFAULT_WIDTH = 32;
export const RIGHT_PANEL_MIN_WIDTH = 20;
export const RIGHT_PANEL_MAX_WIDTH = 60;
export const RIGHT_PANEL_STRIP_COLS = 1;
export const RIGHT_PANEL_MIN_CHILD_COLS = 40;
export const RIGHT_PANEL_MIN_ROWS = 10;
export const RIGHT_PANEL_WHEEL_STEP = 3;
/** Station default width: a share of the terminal, bounded on both sides. */
export const RIGHT_PANEL_AUTO_WIDTH_RATIO = 0.3;
export const RIGHT_PANEL_AUTO_MIN_WIDTH = 44;
export const RIGHT_PANEL_AUTO_MAX_WIDTH = 64;
/** Upper bound of a width chosen by hand (keys, footer buttons, state file). */
export const RIGHT_PANEL_ADJUST_MAX_WIDTH = 120;
export const RIGHT_PANEL_WIDTH_STEP = 4;
/**
 * Share of the panel height taken by the bottom zone (Décisions/Suivi tab bar
 * and its rows), in percent: 30 % by default, adjustable by hand from 20 % to
 * 50 % (drag of the separator, `K`/`J` or Shift+↑/↓). The tree keeps the rest.
 */
export const RIGHT_PANEL_BOTTOM_DEFAULT_PERCENT = 30;
export const RIGHT_PANEL_BOTTOM_MIN_PERCENT = 20;
export const RIGHT_PANEL_BOTTOM_MAX_PERCENT = 50;
export const RIGHT_PANEL_BOTTOM_STEP_PERCENT = 5;

/** Keep a bottom-zone share inside 20–50 %, with one decimal. */
export function clampBottomPercent(percent: number): number {
  if (!Number.isFinite(percent)) return RIGHT_PANEL_BOTTOM_DEFAULT_PERCENT;
  const bounded = Math.min(
    RIGHT_PANEL_BOTTOM_MAX_PERCENT,
    Math.max(RIGHT_PANEL_BOTTOM_MIN_PERCENT, percent),
  );
  return Math.round(bounded * 10) / 10;
}

/**
 * Rows of the bottom zone (tab bar included) for a panel of `panelRows` rows,
 * never under 20 % nor over 50 % of the panel height.
 */
export function bottomZoneRows(panelRows: number, percent: number): number {
  if (!(panelRows > 0)) return 0;
  const low = Math.ceil((panelRows * RIGHT_PANEL_BOTTOM_MIN_PERCENT) / 100);
  const high = Math.max(low, Math.floor((panelRows * RIGHT_PANEL_BOTTOM_MAX_PERCENT) / 100));
  const wanted = Math.round((panelRows * clampBottomPercent(percent)) / 100);
  return Math.min(high, Math.max(low, wanted));
}

/**
 * Proportional panel width for a terminal of `totalCols` columns: 30 % of the
 * terminal, targeting 44 to 64 columns, and never so wide that the
 * session falls under its minimum width when the terminal can hold both.
 */
export function autoRightPanelWidth(totalCols: number): number {
  if (!(totalCols > 0)) return RIGHT_PANEL_DEFAULT_WIDTH;
  const share = Math.round(totalCols * RIGHT_PANEL_AUTO_WIDTH_RATIO);
  const bounded = Math.min(
    RIGHT_PANEL_AUTO_MAX_WIDTH,
    Math.max(RIGHT_PANEL_AUTO_MIN_WIDTH, share),
  );
  const room = totalCols - RIGHT_PANEL_MIN_CHILD_COLS;
  return room >= RIGHT_PANEL_MIN_WIDTH ? Math.min(bounded, room) : bounded;
}

/** A width chosen by hand, kept inside the adjustable range. */
export function clampRightPanelUserWidth(width: number): number {
  return Math.min(
    RIGHT_PANEL_ADJUST_MAX_WIDTH,
    Math.max(RIGHT_PANEL_MIN_WIDTH, Math.trunc(width)),
  );
}

export type RightPanelSessionStatus =
  | "running"
  | "idle"
  | "waiting"
  | "paused"
  | "blocked"
  | "failed"
  | "question"
  | "decision"
  | "unknown";

/**
 * Broker/D capability status for a session (`02-L0.5a` Step 5, r4 §3.1/§4).
 * L0.5a never claims D is available before INJ L2 real qualification.
 */
export type RightPanelDraftCapabilityState =
  | "unavailable"
  | "refused-no-draft-adapter"
  | "refused-no-capability"
  | "unknown";

/** Draft recovery status for a session (`02-L0.5a` Step 5, r4 §3.6). */
export type RightPanelDraftRecoveryState =
  | "none"
  | "restoring-on-ready"
  | "saved-for-recovery"
  | "uncertain";

/** Exact verified native host + incarnation binding for click-time revalidation (`ARCH.md §1 L2.2`). */
export type RightPanelDelegatedChildBinding = Readonly<{
  sessionId: string;
  socketPath: string;
  generation: string;
  incarnation: string;
  pid?: number | undefined;
}>;

/** Provenanced delegated execution rendered under its parent session (`PANEL §4.2`, F9, `ARCH.md §1 L2`). */
export type RightPanelDelegatedChild = Readonly<{
  id: string;
  label: string;
  tool: string;
  /** Declared agent role (`builder`, `archi`, …, fallback `"agent"` at render time; `ARCH.md §3`). */
  role?: string | undefined;
  /** Associated workspace / project path when known. */
  project?: string | undefined;
  workspace?: string | undefined;
  state: "registered" | "pending" | "running" | "throttled" | "failed" | "done" | "cancelled" | "unavailable";
  /** Last known progress or session start, in epoch milliseconds. */
  lastActivityAt?: number;
  origin: "mcp:h2a_run" | "cli:h2a-delegate" | "h2a-subagent" | "claude-subagent" | "web-queue" | "llm-mesh";
  /** Web-job display metadata (QA-4 row 9, r2 §4.1); `nativeBinding` stays undefined. */
  externalState?: import("../subcontractors/webjobs-schema.js").ExternalJobState | undefined;
  conductor?: string | undefined;
  model?: string | undefined;
  order?: string | undefined;
  exitCode?: number | undefined;
  durationMs?: number | undefined;
  transcriptTarget?: import("./unmanaged-transcript.js").TranscriptTarget;
  /** Live terminal session id ONLY when uniquely bound to a verified native row, host & incarnation. */
  sessionId?: string | undefined;
  /** Verified native host + incarnation binding for click-time revalidation. */
  nativeBinding?: RightPanelDelegatedChildBinding | undefined;
  /** True when provenance/audit read was incomplete so activation is suspended (`ARCH.md §1 L2.1`). */
  activationSuspended?: boolean | undefined;
  /** Diagnostic detail for logical-only or suspended child inspection. */
  detail?: string | undefined;
  /** Counter row standing for the parent's closed children; activating it lists or hides them. */
  fold?: boolean | undefined;
  /** Closed child, listed only while its parent's counter row is open. */
  folded?: boolean | undefined;
}>;

/**
 * Extra row rendered under a session row (station states and gestures, S1).
 * Activatable rows join the keyboard navigation and emit `activate-extra-row`;
 * a `whenSelected` row only shows while its session row is selected.
 */
export type RightPanelExtraRow = Readonly<{
  id: string;
  text: string;
  activatable?: boolean;
  whenSelected?: boolean;
}>;

export type RightPanelOwnerRestartDescriptor = Readonly<{
  state: "ready" | "stop-pending" | "stop-unknown" | "unavailable"; id: string; managedName?: string | undefined;
  opId?: string | undefined; revision?: number | undefined; convId?: string | undefined;
  reason?: "stop-unconfirmed" | "conversation-unverified" | "launch-unverified" | "active-elsewhere" | undefined; }>;

export type RightPanelSession = Readonly<{
  id: string;
  convId?: string | undefined;
  label: string;
  /**
   * The raw-hash name this row FELL BACK to when nothing named the lane. The pane
   * draws the identifier it allocated for the lane instead: that hash names
   * whichever lane hashed into it first, so it outlives the lane that owned it.
   */
  laneFallback?: string | undefined;
  mission?: string;
  status: RightPanelSessionStatus;
  delegated?: boolean;
  /** Last known progress or session start, in epoch milliseconds. */
  lastActivityAt?: number;
  /** Last activity of the session, for "most recent of the first group" (S1). */
  mtimeMs?: number;
  /** Pre-localised badges appended after the built-in ones (station, S1). */
  extraBadges?: readonly string[];
  /** Station state/gesture rows listed under this session (S1, r4 §3.6). */
  extraRows?: readonly RightPanelExtraRow[];
  /** Session currently displayed in this attach view ("affichée ici"). */
  displayedHere?: boolean;
  /** Session currently controlled by another terminal/controller ("contrôlée ailleurs"). */
  controlledElsewhere?: boolean;
  /** Compatibility guard held on an older host ("main gardée"). */
  compatGuard?: boolean;
  /** Draft-preserving broker capability (populated via doubles until INJ L2). */
  draftCapability?: RightPanelDraftCapabilityState;
  /** Pending/uncertain draft recovery state (populated via doubles until INJ L2). */
  draftRecovery?: RightPanelDraftRecoveryState;
  /** Provenanced delegated execution names for bottom-bar rendering (`PANEL §4.4`, §11 L1). */
  delegatedNames?: readonly string[];
  /** Provenanced delegated executions for the in-place expander (`PANEL §4.2`, L1). */
  delegatedChildren?: readonly RightPanelDelegatedChild[];
  /** True when the total number of delegations cannot be verified. */
  delegatedDegraded?: boolean;
  /** Diagnostic reason when delegated provenance is incomplete (`ARCH.md §1 L2.1`). */
  delegatedDegradedReason?: string | undefined;
  project?: string;
  /** Explicit workspace display name when provided; derived from `project` otherwise. */
  workspace?: string | undefined;
  /** Native session's working scope, before grouping under a configured project. */
  scope?: string | undefined;
  tool?: string;
  identityDetails?: readonly RightPanelExtraRow[];
  /** Declared agent role (`conductor`, `builder`, `archi`, …, fallback `"agent"`; `ARCH.md §3`). */
  role?: string | undefined;
  profile?: string | undefined;
  /**
   * S2: the registry `convId` equals the conversation id the plan resolved
   * (loader-computed). Absent or false ⇒ no in-place relaunch of this line.
   */
  resumeConversationVerified?: boolean | undefined;
  /**
   * A live agent CLI running OUTSIDE h2a (bare tmux, plain terminal), found by
   * process and cwd: listed read-only, never attached, driven or relaunched.
   */
  unmanaged?: boolean | undefined;
  unmanagedProcess?: import("./unmanaged-sessions.js").UnmanagedLiveSession | undefined;
  /** Running legacy session without a native PTY. Null when its conversation is unknown. */
  readOnlyConversation?: import("./unmanaged-transcript.js").TranscriptTarget | null;
  stoppedByOwner?: boolean | undefined; stopOutcome?: string | undefined;
  ownerRestart?: RightPanelOwnerRestartDescriptor | undefined;
}>;

/** A dead session of the restore plan carried by the station (S2, plan 09-S2). */
export type RightPanelRestorableState =
  | "deferred"
  | "queued"
  | "launching"
  | "ended"
  | "failed";

export type RightPanelRestorableRow = Readonly<{
  /** Plan classification key (`registry:…`, `scan:…`). */
  key: string;
  label: string;
  project?: string | undefined;
  /**
   * Canonical reason id: `launch` for a row taken by the launch file,
   * `launch-cap`, `resume-argv-unverified`, `unresolved-conversation`,
   * `dual-host`, `unknown-view`, or the raw plan code (`unclassified-scan`,
   * `per-project-scan-cap`, …) displayed as-is.
   */
  reason: string;
  /** Localised reason line (station-decorated; the renderer prefers it). */
  reasonText?: string | undefined;
  state: RightPanelRestorableState;
  /** Localised state line (station-decorated; the renderer prefers it). */
  stateText?: string | undefined;
  /** Last known progress or session start, in epoch milliseconds. */
  lastActivityAt?: number;
  /** Issue code of a failed relaunch. */
  code?: string | undefined;
  /** True when sourced from a local snapshot cache (non-authorizing until freshly revalidated; `ARCH.md §1 L3.3`). */
  cached?: boolean | undefined;
  /** Durable owner-stop effect state when relevant (e.g. `effect.unknown`). */
  stopOutcome?: string | undefined;
  /** Relaunch tokens (`h2a run … --no-attach`); absent ⇒ no gesture, ever. */
  relaunch?:
    | Readonly<{
        args: readonly string[];
        env: readonly string[];
        cwd: string;
        /** Managed session name to watch for the first running observation. */
        name?: string | undefined;
      }>
    | undefined;
}>;

/** A pinned session listed under a portfolio group (`ARCH.md §2`: `LocalPin`). */
export type RightPanelPinnedRow = Readonly<{
  previousConvId?: string;
  convId: string;
  label: string;
  /** Live native session id if this pinned conversation is already running. */
  sessionId?: string | undefined;
  /** Live session status if already running. */
  status?: RightPanelSessionStatus | undefined;
  /** Last known progress or session start, in epoch milliseconds. */
  lastActivityAt?: number;
  displayedHere?: boolean | undefined;
  controlledElsewhere?: boolean | undefined;
  /** True when durably stopped by the owner (`ARCH.md §1 L3.1`); blocks restore and clicks even on P0. */
  stoppedByOwner?: boolean | undefined;
  /** External stop effect state when recorded (e.g. `effect.unknown`). */
  stopOutcome?: string | undefined;
  /** True when seeded from local snapshot cache (non-authorizing until freshly revalidated; `ARCH.md §1 L3.3`). */
  cached?: boolean | undefined;
  /** Active writer detected outside the native host (tmux, ~/.claude/sessions, /proc, registry). */
  activeElsewhere?:
    | Readonly<{
        source: "tmux" | "claude-session" | "proc" | "registry" | "unknown";
        detail: string;
        tmuxSession?: string | undefined;
        pid?: number | undefined;
      }>
    | undefined;
  /** CLI of the live or registered session, when known. */
  tool?: string | undefined;
  /** Exact relaunch tokens when stopped and resolvable; absent if unresolved. */
  relaunch?: RightPanelRestorableRow["relaunch"] | undefined;
  /** Transient launch state after the owner clicks to open this session. */
  state?: RightPanelRestorableState | undefined;
  stateText?: string | undefined;
  code?: string | undefined;
  /** Diagnostic reason when unresolved (never launches a substitute). */
  reason?: string | undefined;
  /** Associated workspace / project path (`ARCH.md §3`). */
  project?: string | undefined;
  /** Explicit workspace display name when provided (`ARCH.md §3`). */
  workspace?: string | undefined;
  /** Declared agent role (`conductor`, `builder`, `archi`, …, fallback `"agent"`; `ARCH.md §3`). */
  role?: string | undefined;
  profile?: string | undefined;
  /** L2: sub-agents collapsed under a live conductor in consultation (`--lazy`) mode. */
  delegatedChildren?: readonly RightPanelDelegatedChild[] | undefined;
  delegatedDegraded?: boolean | undefined;
  delegatedDegradedReason?: string | undefined;
  ownerRestart?: RightPanelOwnerRestartDescriptor | undefined;
}>;

export type RightPanelWorkspaceHydrationState =
  | "loading"
  | "ready"
  | "empty"
  | "unavailable"
  | "quarantined"
  | "closed";

export type RightPanelSnapshotPartition = Readonly<{
  ownerKey: string;
  nodeId: string;
  visibilityKey?: string | undefined;
  revisionKey?: string | undefined;
}>;

export type RightPanelConductorSeat = Readonly<{
  workspace: string;
  project?: string;
  /** Other project paths that resolve to this repository's Git common directory. */
  projectAliases?: readonly string[];
  /** Sessions whose checkout resolves to this repository instead of their assigned project. */
  cwdSessionIds?: readonly string[];
  /** Null when the seat lookup could not establish a holder. */
  conductor: string | null;
  /** Seat lookup or terminal verification failure. */
  reason?: string;
  /** Running native session matched to the proven terminal, when available. */
  sessionId?: string;
  stale: boolean;
}>;

export type RightPanelWorkspace = Readonly<{
  title: string;
  /** Canonical group key (`id:<ULID>`, `title:<Title>`, or synthetic `view:other`) (`ARCH.md §1 L1.1`, `§2`). */
  groupKey?: string | undefined;
  /** Configured ULID when present (`ARCH.md §2`). */
  groupId?: string | undefined;
  parentGroupId?: string | undefined;
  /** True when backed by a real `layout.groups` entry eligible for persistent actions (`ARCH.md §1 L1.3`). */
  isConfiguredGroup?: boolean | undefined;
  /** True when the configured portfolio is marked `permanent: true`. */
  permanent?: boolean | undefined;
  /** Supervisor conversation (`P0.managerConvId`, swarm first; `ARCH.md §3 L5`). */
  managerConvId?: string | undefined;
  /** Optional display sort order (`uint`, `ARCH.md §2` / `§3`). */
  order?: number | undefined;
  /** Non-empty when schema/validation keeps this group read-only (`ARCH.md §2`). */
  readOnlyReason?: string | undefined;
  /** Portfolio open/closed state (absent defaults to true/open). */
  open?: boolean | undefined;
  /** Explicit session count for portfolio rows (especially when closed). */
  sessionCount?: number | undefined;
  /** Lazy loading marker (`false` while sessions are still arriving). */
  loaded?: boolean | undefined;
  /** Explicit visibly distinguishable readiness/availability state (`ARCH.md §1 L3.3 & L3.5`). */
  hydrationState?: RightPanelWorkspaceHydrationState | undefined;
  /** Reason shown when `hydrationState === "unavailable"`. */
  unavailableReason?: string | undefined;
  /** True when rows come from a local snapshot cache (never authorizes execution; `ARCH.md §1 L3.3`). */
  cached?: boolean | undefined;
  /** Locally indexed workspace member paths (`ARCH.md §1 L3.3`). */
  members?: readonly string[] | undefined;
  workspaceAssignments?: readonly Pick<H2aGroupManager, "targetWorkspaceId" | "agentRef" | "assignmentRef">[] | undefined;
  conductorSeats?: readonly RightPanelConductorSeat[];
  /** Local pin/stop summary seeded from owner/node index (`ARCH.md §1 L3.3`). */
  pinSummary?: Readonly<{ total: number; stoppedByOwner: number; active: number }> | undefined;
  sessions: readonly RightPanelSession[];
  /** Pinned conversations read from `layout.groups[i].pinned` (`ARCH.md §2`). */
  pinned?: readonly RightPanelPinnedRow[] | undefined;
  /** Non-v1 `schemaVersion` preserved verbatim and read-only (`ARCH.md §2`). */
  unsupportedSchemaVersion?: number | undefined;
  /** Dead sessions of the restore plan under this tab (station only, S2). */
  restorable?: readonly RightPanelRestorableRow[] | undefined;
  /**
   * Localised restorable section header (station-decorated from
   * `station.restorable.header`; the renderer falls back to English).
   */
  restorableHeader?: string | undefined;
}>;

export type RightPanelDossierLinkClass =
  | "local-md"
  | "claude-artifact"
  | "sentropic-artifact"
  | "h2a-decision-dossier"
  | "not-openable";

export type RightPanelDecision = Readonly<{
  id: string;
  title: string;
  kind: "decision" | "question";
  outcome?: "pending" | "deferred";
  /** Explicit blocking impact qualifier (`blocking` stops work, `awaited` does not block work; `ARCH.md §3`). */
  blocking?: boolean | undefined;
  /** Typed blocking discriminant (`blocking` vs `awaited`; absent means indeterminate; `ARCH.md §3`). */
  blockingState?: "blocking" | "awaited" | undefined;
  sessionId?: string;
  /** Exact actor identities (`accountable`, RACI `responsible`, etc.) attached to this decision. */
  actorIds?: readonly string[] | undefined;
  /** Optional logical/delegated agent identity when distinct from sessionId. */
  agentId?: string | undefined;
  dossierLink?: string;
  dossierLinkClass?: RightPanelDossierLinkClass;
  isOwnerGate?: boolean;
  workspace?: string;
  /** Project name whose journal of record produced this row (`PANEL §4.3`, L1). */
  project?: string;
  /** Resolved journal-of-record directory cited on this row (`PANEL §4.3`, L1). */
  journalOfRecord?: string;
  /** Decision/question source kind (`PANEL §4.3`, L1). */
  source?: "track" | "owner-gate" | "h2a-message" | "cli-question";
  /**
   * Explicit decision level (inc5-6). Absent: derived by `resolveDecisionLevel`
   * (CLI question or human action → red, blocking Track decision → orange,
   * otherwise yellow).
   */
  level?: RightPanelDecisionLevel | undefined;
  /** ISO timestamp used for oldest-first ordering within each class (`PANEL §4.3`). */
  createdAt?: string;
  /** Stable revision key used for unseen/seen tracking across refreshes (`PANEL §4.5`). */
  revisionKey?: string;
}>;

/** Read-only Track work item projected into the bottom Tracking pane (`ARCH.md §3`). */
export type RightPanelTrackItem = Readonly<{
  id: string;
  title: string;
  kind?: string | undefined;
  status: string;
  stage?: string | undefined;
  realization?: string | undefined;
  acceptance?: string | undefined;
  workspace?: string | undefined;
  project?: string | undefined;
  journalOfRecord?: string | undefined;
  sessionId?: string | undefined;
  actorIds?: readonly string[] | undefined;
  accountable?: string | undefined;
  wpLabel?: string | undefined;
  source?: "track" | undefined;
}>;

/** Per-project unreadable Track journal entry (`PANEL §4.3`, §11 L1). */
export type RightPanelProjectDecisionsDegraded = Readonly<{
  project: string;
  trackDir: string;
  reason: string;
}>;

export type RightPanelSnapshot = Readonly<{
  workspaces: readonly RightPanelWorkspace[];
  decisions: readonly RightPanelDecision[];
  /** Native session on screen, including children represented only in the tree. */
  displayedSessionId?: string | undefined;
  /** Per-project unreadable Track stores (`PANEL §4.3`, §11 L1). */
  decisionsDegraded?: readonly RightPanelProjectDecisionsDegraded[];
  /** Read-only Track tracking items for the bottom Tracking pane (`ARCH.md §3`). */
  trackItems?: readonly RightPanelTrackItem[] | undefined;
  /** Per-project unreadable Track item stores (`ARCH.md §3`). */
  trackDegraded?: readonly RightPanelProjectDecisionsDegraded[] | undefined;
  /** True when unattributed delegated work exists without proven parent (`PANEL §4.2`). */
  unattributedDelegatedDegraded?: boolean;
  /** Registry refusal detail of the station restore plan (S2, said in the foot). */
  restorablePlanRefused?: string | undefined;
  /** Deduplicated attention subject count (`PANEL §4.5`). */
  attentionCount: number;
  /** True when another session or an unseen pending decision needs owner attention (`PANEL §4.5`). */
  collapsedLit: boolean;
  degraded: boolean;
  /** Owner/node partition key for local snapshot caching and invalidation (`ARCH.md §1 L3.3`). */
  partition?: RightPanelSnapshotPartition | undefined;
  /** True when this snapshot is a cached/seeded local view (never authorizes execution). */
  cached?: boolean | undefined;
  /** Non-interactive lines closing the session list (station dead count, S1.1). */
  footerRows?: readonly string[];
}>;

export type RightPanelView = "sessions" | "decisions" | "track";

/**
 * Selection and activation remain two distinct actions (`02-L0.5a` Step 5).
 * L0.5a never switches leases on activation — S1 wires `activate-session`.
 */
export type RightPanelAction =
  | { type: "detach" }
  | { type: "toggle" }
  | { type: "open-chat"; cwd: string | undefined }
  | { type: "select-tab"; index: number }
  | { type: "select-view"; view: RightPanelView }
  /** Suivi: show or hide the done and cancelled items (inc5-4 C). */
  | { type: "toggle-track-closed"; shown: boolean }
  /** Suivi: a click on an item row selects it (inc5-4 C). */
  | { type: "select-track-item"; index: number }
  | { type: "select-workspace"; groupKey: string; workspace: string }
  | { type: "toggle-workspace"; groupKey: string; workspace: string; expanded: boolean }
  | { type: "select-session"; index: number; sessionId?: string }
  | { type: "activate-session"; index: number; sessionId?: string }
  | { type: "toggle-delegated-expander"; sessionId: string; expanded: boolean }
  | {
      type: "select-delegated-child";
      parentSessionId: string;
      childId: string;
      sessionId?: string;
    }
  | {
      type: "activate-delegated-child";
      parentSessionId: string;
      childId: string;
      sessionId?: string;
    }
  | { type: "activate-extra-row"; sessionId: string; rowId: string }
  | { type: "toggle-restorable-expander"; tab: string; groupKey?: string; expanded: boolean }
  | { type: "toggle-restorable-archive"; tab: string; groupKey?: string; expanded: boolean }
  | { type: "toggle-portfolio"; tab: string; groupKey?: string; open: boolean }
  | {
      type: "activate-pinned-session";
      tab: string;
      groupKey?: string;
      convId: string;
      label: string;
      sessionId?: string;
    }
  /**
   * Panel width changed by hand (footer buttons, keys, drag of the vertical
   * separator). `commit: false` is a drag preview: only the panel follows,
   * the session is resized once, at the release.
   */
  | { type: "resize-panel"; width: number; commit?: boolean }
  /** Bottom-zone share changed by hand; `commit` marks the end of the gesture. */
  | { type: "resize-bottom"; percent: number; commit: boolean }
  | { type: "activate-restorable-row"; key: string }
  | { type: "select-decision"; index: number; decisionId?: string }
  | { type: "activate-decision"; index: number; decisionId?: string }
  | { type: "open-link"; target: string }
  | { type: "scroll"; offset: number; delta: number }
  /** Pane display: a wheel notch over a session that does not read the mouse. */
  | { type: "cli-wheel"; up: boolean }
  | { type: "transcript-page"; up: boolean }
  | { type: "close-transcript" }
  /**
   * Drag in the session zone of a session that did not ask for the mouse:
   * pane selection, 0-based cell of the session zone. `end` copies; a
   * `ctrl` start released without a drag opens the link under the cell.
   */
  | { type: "session-select"; phase: "start" | "extend" | "end"; row: number; col: number; ctrl?: true }
  /** Ctrl+click on a link of a session that asked for the mouse (not forwarded). */
  | { type: "session-link"; row: number; col: number }
  /** Middle click in the session zone: paste the primary selection. */
  | { type: "session-paste" };

export type RightPanelGlyphWidthOracle = (glyph: string) => number;

const OWNER_STOP_SIGN = "■";

const GLYPHS: Record<
  RightPanelSessionStatus,
  { symbol: string; ansi: string; attention: boolean }
> = {
  running: { symbol: "▶", ansi: "\x1b[32m", attention: false },
  idle: { symbol: "○", ansi: "\x1b[37m", attention: false },
  waiting: { symbol: "◐", ansi: "\x1b[34m", attention: false },
  paused: { symbol: OWNER_STOP_SIGN, ansi: "\x1b[37m", attention: false },
  blocked: { symbol: "✖", ansi: "\x1b[31m", attention: true },
  failed: { symbol: "✖", ansi: "\x1b[31m", attention: true },
  question: { symbol: "?", ansi: "\x1b[33m", attention: true },
  decision: { symbol: "◆", ansi: "\x1b[35m", attention: true },
  // PANEL §10: distinct glyph from question (`?` is question-only).
  unknown: { symbol: "·", ansi: "\x1b[2m", attention: false },
};

/**
 * Width-stable ASCII fallback glyphs (`PANEL §10`, L1 Étape 4).
 * Used whenever a terminal width oracle disagrees with F6 display-column accounting.
 */
const FALLBACK_GLYPHS: Record<RightPanelSessionStatus, string> = {
  running: ">",
  idle: "o",
  waiting: "~",
  paused: "#",
  blocked: "x",
  failed: "x",
  question: "?",
  decision: "D",
  unknown: ".",
};

export function sessionStatusGlyph(status: RightPanelSessionStatus) {
  return GLYPHS[status] ?? GLYPHS.unknown;
}

/**
 * Resolve a status glyph verified against an optional terminal width oracle
 * (`PANEL §10`, `14-L1.md` Étape 4). If the oracle reports a different column
 * width than F6 `panelDisplayColumns`, substitutes the stable text fallback
 * (e.g. `#` for `paused`) instead of padding around a broken glyph.
 */
export function resolveStatusGlyph(
  status: RightPanelSessionStatus,
  widthOracle?: RightPanelGlyphWidthOracle,
): { symbol: string; ansi: string; attention: boolean } {
  const base = GLYPHS[status] ?? GLYPHS.unknown;
  if (!widthOracle) return base;
  const expected = panelDisplayColumns(base.symbol);
  if (checkedGlyphWidth(base.symbol, widthOracle) !== expected) {
    return { ...base, symbol: FALLBACK_GLYPHS[status] ?? FALLBACK_GLYPHS.unknown };
  }
  return base;
}

function checkedGlyphWidth(glyph: string, oracle?: RightPanelGlyphWidthOracle): number {
  try {
    return oracle ? oracle(glyph) : panelDisplayColumns(glyph);
  } catch {
    return -1;
  }
}

type RightPanelConfigLike = {
  rightPanel?: {
    enabled?: boolean;
    width?: number;
    trackDirs?: Record<string, string>;
  };
};

function flagValue(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "on", "yes", "enabled"].includes(v)) return true;
  if (["0", "false", "off", "no", "disabled"].includes(v)) return false;
  return undefined;
}

/** Default OFF: only an explicit env or config opt-in enables the panel. */
export function resolveRightPanelEnabled(
  env: NodeJS.ProcessEnv = process.env,
  config?: RightPanelConfigLike,
): boolean {
  const fromEnv = flagValue(env.H2A_RIGHT_PANEL);
  if (fromEnv !== undefined) return fromEnv;
  return config?.rightPanel?.enabled === true;
}

/**
 * Width set explicitly by the environment or the configuration, clamped; or
 * undefined when neither names one (the station then sizes the panel itself).
 */
export function explicitRightPanelWidth(
  env: NodeJS.ProcessEnv = process.env,
  config?: RightPanelConfigLike,
): number | undefined {
  const fromEnv = Number.parseInt(env.H2A_RIGHT_PANEL_WIDTH ?? "", 10);
  const raw = Number.isFinite(fromEnv) && fromEnv > 0
    ? fromEnv
    : config?.rightPanel?.width;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return Math.min(
    RIGHT_PANEL_MAX_WIDTH,
    Math.max(RIGHT_PANEL_MIN_WIDTH, Math.trunc(raw)),
  );
}

export function resolveRightPanelWidth(
  env: NodeJS.ProcessEnv = process.env,
  config?: RightPanelConfigLike,
): number {
  return explicitRightPanelWidth(env, config) ?? RIGHT_PANEL_DEFAULT_WIDTH;
}

/**
 * Columns reserved for the side panel. Delegates to the single geometry
 * function (`computePanelGeometry`, `ARCH.md §3 L4`).
 */
export function rightPanelReservedCols(args: {
  totalCols: number;
  totalRows?: number;
  width: number;
  open: boolean;
  side?: PanelSide;
  enabled?: boolean;
  collapsedStripSupported?: boolean;
}): number {
  return computePanelGeometry({
    totalCols: args.totalCols,
    totalRows: args.totalRows,
    panelWidth: args.width,
    open: args.open,
    side: args.side,
    enabled: args.enabled,
    collapsedStripSupported: args.collapsedStripSupported,
  }).reservedCols;
}

export function decisionSeenKey(decision: Pick<RightPanelDecision, "id" | "revisionKey">): string {
  return decision.revisionKey ?? decision.id;
}

/**
 * Build a deduplicated RightPanelSnapshot following `PANEL §4.5`:
 * - Delegated sub-sessions are filtered out of top-level rows.
 * - `deferred` decisions stay listed (without `*`) and never count as attention
 *   or light the collapsed marker.
 * - `attentionCount` counts unique subjects: each other live session needing
 *   attention counts once, plus each unseen pending decision not attributed to
 *   an already-counted session (or attached session) counts once.
 * - `collapsedLit` is true iff another session (≠ currentSessionId) is
 *   blocked/failed/question or has an unseen pending decision, OR any unseen
 *   pending decision exists.
 */
export const DEFAULT_AGENT_ROLE = "agent";
export { formatPortfolioDisplayTitle, sortLayoutGroups };

/**
 * Normalize a declared agent role (`conductor`, `builder`, `archi`, …),
 * discarding internal technical markers (`"job"`, `"unknown"`) so callers fall back
 * cleanly to `"agent"` (`ARCH.md §3`).
 */
export function normalizeDisplayRole(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!cleaned || cleaned === "job" || cleaned === "unknown") return undefined;
  if (cleaned === "architect") return "archi";
  if (cleaned === "agents") return "agent";
  return cleaned;
}

export function normalizeDisplayProfile(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const id = raw.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  switch (id) {
    case "assistant-d-activite": return "assistant-activite";
    case "controle-de-poste": return "controle-poste";
    default: return id || undefined;
  }
}

function repoProfileLabel(profile: string | undefined): string | undefined {
  switch (profile) {
    case undefined:
    case "conductor": return undefined;
    case "assistant-activite": return "assistant";
    case "controle-poste": return "contrôle poste";
    case "builder-generique": return "builder";
    default: return profile.replace(/-/g, " ");
  }
}

/**
 * Derive a repository/workspace display name from a configured project string or path
 * (`ARCH.md §3`): collapses `/.lanes/*` & `/.worktrees/*` worktrees to the repo name,
 * reduces `<name>/<name>` (`p18-abc/p18-abc`) to `<name>`, and preserves repo-less names.
 */
export function formatWorkspaceRepoName(rawProject: string): string {
  const cleaned = rawProject
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ")
    .replace(/\\/g, "/")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\/+$/, "");
  if (!cleaned) return "";
  const withoutWorktree = cleaned.replace(/\/(?:\.lanes|\.worktrees|\.claude\/worktrees)\/.+$/u, "");
  const srcMatch = /^.*\/src\/(.+)$/u.exec(withoutWorktree);
  let normalized = srcMatch?.[1] ? srcMatch[1] : withoutWorktree;
  if (normalized.startsWith("/")) {
    const parts = normalized.split("/").filter(Boolean);
    normalized = parts[parts.length - 1] ?? normalized;
  }
  const segs = normalized.split("/").filter(Boolean);
  if (segs.length === 2 && segs[0] === segs[1]) {
    return segs[0]!;
  }
  return normalized;
}

/**
 * Resolve the typed blocking discriminant for a Track decision (`blocking` stops work,
 * `awaited` does not block work). Leaves impact `undefined` when unstated (`ARCH.md §3`).
 */
export function resolveDecisionBlockingState(
  decision: Pick<RightPanelDecision, "blockingState" | "blocking">,
): "blocking" | "awaited" | undefined {
  if (decision.blockingState === "blocking" || decision.blockingState === "awaited") {
    return decision.blockingState;
  }
  if (typeof decision.blocking === "boolean") {
    return decision.blocking ? "blocking" : "awaited";
  }
  return undefined;
}

/**
 * Decision levels of the pane (inc5-6, owner 01/12):
 * - `red`: everything is blocked, the agent no longer works and waits for an
 *   answer (a question of its CLI, or a human action such as a 2FA code);
 * - `orange`: a decision or action blocks one workstream of the agent, not
 *   all its activities (a Track decision that blocks an item);
 * - `yellow`: a decision is awaited and blocks nothing.
 */
export type RightPanelDecisionLevel = "red" | "orange" | "yellow";

const DECISION_LEVEL_RANK: Readonly<Record<RightPanelDecisionLevel, number>> = {
  yellow: 1,
  orange: 2,
  red: 3,
};

export function resolveDecisionLevel(
  decision: Pick<RightPanelDecision, "level" | "source" | "blockingState" | "blocking" | "outcome">,
): RightPanelDecisionLevel {
  if (decision.level === "red" || decision.level === "orange" || decision.level === "yellow") {
    return decision.level;
  }
  if (decision.source === "cli-question") return "red";
  if (decision.outcome !== "deferred" && resolveDecisionBlockingState(decision) === "blocking") {
    return "orange";
  }
  return "yellow";
}

/** Most severe of two levels (`undefined` is "no level"). */
export function maxDecisionLevel(
  a: RightPanelDecisionLevel | undefined,
  b: RightPanelDecisionLevel | undefined,
): RightPanelDecisionLevel | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return DECISION_LEVEL_RANK[b] > DECISION_LEVEL_RANK[a] ? b : a;
}

/** Most severe level of a decision list, or `undefined` when empty. */
export function strongestDecisionLevel(
  decisions: readonly Pick<RightPanelDecision, "level" | "source" | "blockingState" | "blocking" | "outcome">[],
): RightPanelDecisionLevel | undefined {
  let best: RightPanelDecisionLevel | undefined;
  for (const d of decisions) {
    best = maxDecisionLevel(best, resolveDecisionLevel(d));
    if (best === "red") return best;
  }
  return best;
}

/** How state signs and row icons are drawn on this terminal. */
export type RightPanelGlyphStyle = Readonly<{
  /** Enable CLI marks and emoji variants of auxiliary badges. */
  emoji: boolean;
  /** No SGR color at all (`NO_COLOR`, `TERM=dumb`). */
  monochrome: boolean;
  /** 256-color palette available (orange = color 208), else bright yellow. */
  colors256: boolean;
  trueColor?: boolean;
}>;

/** Default OFF only for terminals known not to draw colored emoji. */
export function resolvePanelEmoji(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = flagValue(env.H2A_PANEL_EMOJI);
  if (flag !== undefined) return flag;
  const term = (env.TERM ?? "").toLowerCase();
  if (term === "linux" || term === "dumb" || term.startsWith("vt") || term === "cons25") return false;
  return true;
}

export function resolvePanelColors256(env: NodeJS.ProcessEnv = process.env): boolean {
  const colorterm = (env.COLORTERM ?? "").toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") return true;
  return /256|direct|truecolor/i.test(env.TERM ?? "");
}

const CLI_MARKS: Readonly<Record<string, string>> = {
  claude: "✴️",
  codex: "🌀",
  muse: "Ⓜ️",
  gemini: "✨",
  agy: "✨",
  vibe: "🐱",
};

const DECISION_LEVEL_LABEL: Readonly<Record<RightPanelDecisionLevel, string>> = {
  red: "Tout bloqué",
  orange: "Partielle",
  yellow: "Attendue",
};

type TreeState = RightPanelDecisionLevel | "paused" | "idle" | "running";

const STATE_RGB: Readonly<Record<TreeState, string>> = {
  red: "255;75;75",
  orange: "255;154;31",
  yellow: "255;212;0",
  paused: "255;255;255",
  idle: "189;179;186",
  running: "62;196;109",
};

const TREE_STATE_RANK: Readonly<Record<TreeState, number>> = {
  running: 0,
  idle: 1,
  paused: 2,
  yellow: 3,
  orange: 4,
  red: 5,
};

function mostSevereState(a: TreeState | undefined, b: TreeState): TreeState {
  return a === undefined || TREE_STATE_RANK[b] > TREE_STATE_RANK[a] ? b : a;
}

function sessionTreeState(
  status: RightPanelSessionStatus,
  level: RightPanelDecisionLevel | undefined,
): TreeState {
  if (status === "blocked" || status === "question") return "red";
  if (level !== undefined) return level;
  if (status === "decision") return "yellow";
  if (status === "paused" || status === "running") return status;
  return "idle";
}

/** Monochrome fallback without emoji: three distinct dots. */
const LEVEL_MONO_DOT: Readonly<Record<RightPanelDecisionLevel, string>> = {
  red: "●",
  orange: "◐",
  yellow: "◔",
};

export function decisionLevelSgr(level: RightPanelDecisionLevel, colors256: boolean): string {
  if (level === "red") return "\x1b[31m";
  if (level === "orange") return colors256 ? "\x1b[38;5;208m" : "\x1b[93m";
  return "\x1b[33m";
}

/** A one-cell sign shared by tree states and the decision list. */
export function stateSign(
  state: TreeState,
  style: RightPanelGlyphStyle,
  widthOracle?: RightPanelGlyphWidthOracle,
): { plain: string; styled: string } {
  let plain: string;
  let ansi: string;
  if (state === "red" || state === "orange" || state === "yellow") {
    const dot = style.monochrome ? LEVEL_MONO_DOT[state] : "●";
    plain = checkedGlyphWidth(dot, widthOracle) === 1 ? dot : { red: "!", orange: ":", yellow: "." }[state];
    ansi = decisionLevelSgr(state, style.colors256);
  } else {
    const glyph = resolveStatusGlyph(state, widthOracle);
    plain = glyph.symbol;
    ansi = glyph.ansi;
  }
  const color = style.trueColor ? `\x1b[38;2;${STATE_RGB[state]}m` : ansi;
  return { plain, styled: style.monochrome ? plain : `${color}${plain}\x1b[0m` };
}

/**
 * Auxiliary badges drawn before the state sign. Unknown labels keep their text.
 */
type RowIcon = Readonly<{ emoji: string; ascii: string; sgr: string }>;

const TAG_ICONS: Readonly<Record<string, RowIcon>> = {
  ailleurs: { emoji: "↗", ascii: "^", sgr: "\x1b[2m" },
  "effet inconnu": { emoji: "⚠", ascii: "!", sgr: "\x1b[33m" },
  indisponible: { emoji: "⚠", ascii: "!", sgr: "\x1b[33m" },
  suspendu: { emoji: "⏸", ascii: "=", sgr: "\x1b[33m" },
  récup: { emoji: "✎", ascii: "d", sgr: "\x1b[36m" },
  "restoring-on-ready": { emoji: "✎", ascii: "d", sgr: "\x1b[36m" },
  uncertain: { emoji: "✎", ascii: "d", sgr: "\x1b[33m" },
  "D:refus": { emoji: "⊘", ascii: "-", sgr: "\x1b[2m" },
  "shell (CLI sortie)": { emoji: "$", ascii: "$", sgr: "\x1b[33m" },
  "shell (CLI exited)": { emoji: "$", ascii: "$", sgr: "\x1b[33m" },
};

const HIDDEN_TREE_TAGS: ReadonlySet<string> = new Set([
  "ici",
  "arrêt manuel",
  "gardée",
  "manuel",
  "manual-only",
  "non géré",
]);

export function rowIconFor(tag: string): RowIcon | undefined {
  return Object.hasOwn(TAG_ICONS, tag) ? TAG_ICONS[tag] : undefined;
}

/** Split row tags into auxiliary badges and leftover labels. */
export function iconizeRowTags(
  tags: readonly string[],
  style: RightPanelGlyphStyle,
): { icons: Array<{ plain: string; styled: string }>; labels: string[] } {
  const icons: Array<{ plain: string; styled: string }> = [];
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    if (HIDDEN_TREE_TAGS.has(tag)) continue;
    const icon = rowIconFor(tag);
    if (!icon) {
      labels.push(tag);
      continue;
    }
    const plain = style.emoji ? icon.emoji : icon.ascii;
    if (seen.has(plain)) continue;
    seen.add(plain);
    // A colored emoji carries its own color; text glyphs take the icon SGR.
    const ownColor = style.emoji && panelDisplayColumns(plain) === 2;
    icons.push({
      plain,
      styled: style.monochrome || ownColor ? plain : `${icon.sgr}${plain}\x1b[0m`,
    });
  }
  return { icons, labels };
}

export function buildRightPanelSnapshot(args: {
  currentSessionId?: string;
  groups: readonly RightPanelWorkspace[];
  decisions: readonly RightPanelDecision[];
  decisionsDegraded?: readonly RightPanelProjectDecisionsDegraded[];
  trackItems?: readonly RightPanelTrackItem[] | undefined;
  trackDegraded?: readonly RightPanelProjectDecisionsDegraded[] | undefined;
  unattributedDelegatedDegraded?: boolean;
  restorablePlanRefused?: string | undefined;
  seenDecisionKeys?: ReadonlySet<string>;
  degraded?: boolean;
  partition?: RightPanelSnapshotPartition | undefined;
  cached?: boolean | undefined;
}): RightPanelSnapshot {
  const orderedGroups = sortLayoutGroups(args.groups);
  const workspaces: RightPanelWorkspace[] = orderedGroups.map((g) => ({
    title: g.title,
    ...(g.groupKey !== undefined ? { groupKey: g.groupKey } : {}),
    ...(g.groupId !== undefined ? { groupId: g.groupId } : {}),
    ...(g.parentGroupId !== undefined ? { parentGroupId: g.parentGroupId } : {}),
    ...(g.isConfiguredGroup !== undefined ? { isConfiguredGroup: g.isConfiguredGroup } : {}),
    ...(g.permanent !== undefined ? { permanent: g.permanent } : {}),
    ...(g.managerConvId !== undefined ? { managerConvId: g.managerConvId } : {}),
    ...(g.order !== undefined ? { order: g.order } : {}),
    ...(g.readOnlyReason !== undefined ? { readOnlyReason: g.readOnlyReason } : {}),
    ...(g.open !== undefined ? { open: g.open } : {}),
    ...(g.sessionCount !== undefined ? { sessionCount: g.sessionCount } : {}),
    ...(g.loaded !== undefined ? { loaded: g.loaded } : {}),
    ...(g.hydrationState !== undefined ? { hydrationState: g.hydrationState } : {}),
    ...(g.unavailableReason !== undefined ? { unavailableReason: g.unavailableReason } : {}),
    ...(g.cached !== undefined ? { cached: g.cached } : {}),
    ...(g.members !== undefined ? { members: g.members } : {}),
    ...(g.workspaceAssignments !== undefined ? { workspaceAssignments: g.workspaceAssignments } : {}),
    ...(g.conductorSeats !== undefined ? { conductorSeats: g.conductorSeats } : {}),
    ...(g.pinSummary !== undefined ? { pinSummary: g.pinSummary } : {}),
    // Delegated sub-sessions stay hidden from the human list by default.
    sessions: g.sessions.filter((s) => s.delegated !== true),
    ...(g.pinned !== undefined ? { pinned: g.pinned } : {}),
    ...(g.unsupportedSchemaVersion !== undefined
      ? { unsupportedSchemaVersion: g.unsupportedSchemaVersion }
      : {}),
    // S2: the restorable dead sessions of the plan travel with their tab.
    ...(g.restorable !== undefined ? { restorable: g.restorable } : {}),
    ...(g.restorableHeader !== undefined ? { restorableHeader: g.restorableHeader } : {}),
  }));

  // PANEL §4.3: one list — decisions first, then questions, oldest first within each class.
  const orderedDecisions = args.decisions
    .map((d, idx) => ({ d, idx }))
    .sort((a, b) => {
      const classA = a.d.kind === "question" ? 1 : 0;
      const classB = b.d.kind === "question" ? 1 : 0;
      if (classA !== classB) return classA - classB;
      if (a.d.createdAt && b.d.createdAt) {
        const cmp = a.d.createdAt.localeCompare(b.d.createdAt);
        if (cmp !== 0) return cmp;
      }
      return a.idx - b.idx;
    })
    .map((entry) => entry.d);

  const seen = args.seenDecisionKeys;
  const isUnseenPending = (d: RightPanelDecision): boolean => {
    if (d.outcome === "deferred") return false;
    if (!seen) return true;
    return !seen.has(decisionSeenKey(d));
  };

  // Track which other-sessions have an unseen pending decision attributed to them.
  const sessionsWithUnseenDecision = new Set<string>();
  const unseenPendingDecisions: RightPanelDecision[] = [];
  for (const d of orderedDecisions) {
    if (!isUnseenPending(d)) continue;
    unseenPendingDecisions.push(d);
    if (d.sessionId) sessionsWithUnseenDecision.add(d.sessionId);
  }

  const countedSessionIds = new Set<string>();
  let collapsedLit = false;

  for (const ws of workspaces) {
    for (const s of ws.sessions) {
      if (s.id === args.currentSessionId) continue;
      if (s.status === "blocked" || s.status === "failed" || s.status === "question") {
        countedSessionIds.add(s.id);
        collapsedLit = true;
      } else if (s.status === "decision") {
        // A session whose status is "decision" lights the marker when it has an
        // unseen pending decision (or when no explicit seen set was provided).
        if (!seen || sessionsWithUnseenDecision.has(s.id)) {
          countedSessionIds.add(s.id);
          collapsedLit = true;
        }
      } else if (sessionsWithUnseenDecision.has(s.id)) {
        countedSessionIds.add(s.id);
        collapsedLit = true;
      }
    }
  }

  let unattributedUnseenCount = 0;
  for (const d of unseenPendingDecisions) {
    // Any unseen pending decision lights the collapsed marker (unless it was
    // specifically bound to the attached session — wait: PANEL §4.5 says "any
    // pending decision created or revised since the owner last opened the panel").
    if (d.sessionId && countedSessionIds.has(d.sessionId)) {
      continue;
    }
    if (d.sessionId && d.sessionId === args.currentSessionId) {
      continue;
    }
    unattributedUnseenCount += 1;
    collapsedLit = true;
  }

  const decisionsDegraded =
    args.decisionsDegraded && args.decisionsDegraded.length > 0
      ? [...args.decisionsDegraded]
      : undefined;
  const trackItems =
    args.trackItems !== undefined ? [...args.trackItems] : undefined;
  const trackDegraded =
    args.trackDegraded && args.trackDegraded.length > 0
      ? [...args.trackDegraded]
      : undefined;

  return {
    workspaces,
    decisions: orderedDecisions,
    ...(args.currentSessionId ? { displayedSessionId: args.currentSessionId } : {}),
    ...(decisionsDegraded ? { decisionsDegraded } : {}),
    ...(trackItems !== undefined ? { trackItems } : {}),
    ...(trackDegraded ? { trackDegraded } : {}),
    ...(args.unattributedDelegatedDegraded === true
      ? { unattributedDelegatedDegraded: true }
      : {}),
    // S2: a refused restore plan is said once, in the foot of the station.
    ...(args.restorablePlanRefused !== undefined
      ? { restorablePlanRefused: args.restorablePlanRefused }
      : {}),
    attentionCount: countedSessionIds.size + unattributedUnseenCount,
    collapsedLit,
    degraded:
      args.degraded === true ||
      (decisionsDegraded?.length ?? 0) > 0 ||
      (trackDegraded?.length ?? 0) > 0,
    ...(args.partition !== undefined ? { partition: args.partition } : {}),
    ...(args.cached !== undefined ? { cached: args.cached } : {}),
  };
}

export type TrackDecisionRow = {
  id: string;
  title: string;
  outcome?: string;
  blocking?: boolean;
  blockingState?: "blocking" | "awaited";
  workspace?: string;
  accountable?: string;
  actorIds?: readonly string[];
  createdAt?: string;
  openQuestionCount?: number;
  artifacts?: readonly (
    | { kind: "h2a-decision-dossier"; negotiationRef: string; dossierHash?: string; label?: string }
    | { kind: "rendered-view"; viewRef: string; label?: string }
    | { kind: "mockup"; viewRef: string; label?: string }
  )[];
  /** Legacy test-fixture compatibility fields (real Track rows use `artifacts[]` / item `links[]`). */
  dossier?: { path?: string; url?: string; link?: string } | string;
  dossierLink?: string;
  sessionId?: string;
  qa?: readonly { question?: string; answer?: unknown }[];
};

export function classifyDossierRef(
  ref: string,
  repoRoot?: string,
): { link: string; linkClass: RightPanelDossierLinkClass } {
  const trimmed = ref.trim();
  if (trimmed.startsWith("https://claude.ai/")) {
    return { link: trimmed, linkClass: "claude-artifact" };
  }
  if (/^https?:\/\/[^/]*sentropic[^/]*\//i.test(trimmed)) {
    return { link: trimmed, linkClass: "sentropic-artifact" };
  }
  if (trimmed.startsWith("chat:")) {
    return { link: trimmed, linkClass: "not-openable" };
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) && /\.md$/i.test(trimmed)) {
    const resolved =
      repoRoot && !trimmed.startsWith("/")
        ? `${repoRoot.replace(/\/+$/, "")}/${trimmed.replace(/^\.\//, "")}`
        : trimmed;
    return { link: resolved, linkClass: "local-md" };
  }
  return { link: trimmed, linkClass: "not-openable" };
}

function dossierLinkOf(
  row: TrackDecisionRow,
  repoRoot?: string,
): { link: string; linkClass: RightPanelDossierLinkClass } | undefined {
  // Priority 1: real Track `artifacts[]` in addition order (`PANEL §4.3`).
  if (Array.isArray(row.artifacts)) {
    for (const art of row.artifacts) {
      if (art.kind === "h2a-decision-dossier" && typeof art.negotiationRef === "string" && art.negotiationRef) {
        return { link: art.negotiationRef, linkClass: "h2a-decision-dossier" };
      }
      if ((art.kind === "rendered-view" || art.kind === "mockup") && typeof art.viewRef === "string" && art.viewRef) {
        return classifyDossierRef(art.viewRef, repoRoot);
      }
    }
  }
  // Fallback for synthetic unit fixtures that pass direct link fields.
  if (typeof row.dossierLink === "string" && row.dossierLink) {
    return classifyDossierRef(row.dossierLink, repoRoot);
  }
  if (typeof row.dossier === "string" && row.dossier) {
    return classifyDossierRef(row.dossier, repoRoot);
  }
  if (row.dossier && typeof row.dossier === "object") {
    const raw = row.dossier.path ?? row.dossier.url ?? row.dossier.link;
    if (raw) return classifyDossierRef(raw, repoRoot);
  }
  return undefined;
}

/** Pending/deferred Track decisions plus their unanswered questions. */
export function decisionsFromTrackDecisions(
  rows: readonly TrackDecisionRow[],
  opts?: { repoRoot?: string },
): RightPanelDecision[] {
  const out: RightPanelDecision[] = [];
  for (const row of rows) {
    if (row.outcome !== "pending" && row.outcome !== "deferred") continue;
    const isOwnerGate = row.title.trimStart().startsWith("OWNER GATE");
    const unanswered =
      isOwnerGate ||
      (typeof row.openQuestionCount === "number" && row.openQuestionCount > 0) ||
      (row.qa ?? []).some(
        (q) => q.answer === undefined || q.answer === null || q.answer === "",
      );
    const derived = dossierLinkOf(row, opts?.repoRoot);
    const blockingState = resolveDecisionBlockingState({
      blockingState: row.blockingState,
      blocking: row.blocking,
    });
    const actorList = [
      ...(typeof row.accountable === "string" && row.accountable.trim() ? [row.accountable.trim()] : []),
      ...(Array.isArray(row.actorIds)
        ? row.actorIds.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
        : []),
    ];
    out.push({
      id: row.id,
      title: row.title,
      kind: unanswered ? "question" : "decision",
      outcome: row.outcome,
      ...(blockingState !== undefined ? { blockingState, blocking: blockingState === "blocking" } : {}),
      ...(actorList.length > 0 ? { actorIds: [...new Set(actorList)] } : {}),
      ...(isOwnerGate ? { isOwnerGate: true } : {}),
      ...(row.workspace ? { workspace: row.workspace } : {}),
      ...(row.sessionId ? { sessionId: row.sessionId } : {}),
      ...(typeof row.createdAt === "string" && row.createdAt ? { createdAt: row.createdAt } : {}),
      ...(derived
        ? { dossierLink: derived.link, dossierLinkClass: derived.linkClass }
        : {}),
      revisionKey: `${row.id}:${row.outcome}:${row.title}:${blockingState ?? ""}:${derived?.link ?? ""}:${unanswered ? "q" : "d"}`,
    });
  }
  return out;
}

export type SgrMouseEvent = ParsedSgrMouseEvent;

const SGR_MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

/** Parse complete SGR mouse sequences; an incomplete tail stays in `rest`. */
export function parseSgrMouse(data: string): {
  events: SgrMouseEvent[];
  rest: string;
} {
  const events: SgrMouseEvent[] = [];
  let rest = data;
  let match: RegExpExecArray | null;
  SGR_MOUSE_RE.lastIndex = 0;
  let consumedUpTo = 0;
  while ((match = SGR_MOUSE_RE.exec(data)) !== null) {
    const button = Number(match[1]);
    events.push({
      button,
      x: Number(match[2]),
      y: Number(match[3]),
      release: match[4] === "m",
      wheel: (button & 64) !== 0,
      shift: (button & 4) !== 0,
    });
    consumedUpTo = match.index + match[0].length;
  }
  if (events.length > 0) {
    const tail = data.slice(consumedUpTo);
    const first = data.indexOf("\x1b[<");
    const head = first >= 0 ? data.slice(0, first) : "";
    rest = head + tail;
  }
  return { events, rest };
}

export type MouseRoute = Readonly<{
  zone: "panel" | "cli" | "native-selection" | "status-marker" | "status-bar";
  forwardToCli: boolean;
  /** Child-local 1-based X coordinate when `zone === "cli"`. */
  childX?: number;
}>;

export function routePanelMouse(
  event: SgrMouseEvent,
  geom: {
    totalCols: number;
    totalRows: number;
    childCols: number;
    open: boolean;
    side?: PanelSide;
    reservedCols?: number;
    panelStartCol?: number;
    panelEndCol?: number;
    childColOffset?: number;
    statusBarActive?: boolean;
    statusBarMarker?: RightPanelBarMarkerState;
  },
  opts: { cliMouseEnabled: boolean },
): MouseRoute {
  if (event.shift) return { zone: "native-selection", forwardToCli: false };
  const side: PanelSide = geom.side ?? geom.statusBarMarker?.side ?? DEFAULT_PANEL_SIDE;
  // When the bottom bar is active, the entire last row is reserved (PANEL:181, :385).
  const barActive = geom.statusBarActive !== false;
  if (barActive && event.y >= geom.totalRows) {
    const span = rightPanelStatusBarHitSpan(
      geom.totalCols,
      geom.statusBarMarker ?? { enabled: true, lit: false, side },
      side,
    );
    if (span && event.x >= span.startCol && event.x <= span.endCol) {
      return { zone: "status-marker", forwardToCli: false };
    }
    return { zone: "status-bar", forwardToCli: false };
  }
  const reservedCols = geom.reservedCols ?? Math.max(0, geom.totalCols - geom.childCols);
  const resolved: PanelGeometry =
    geom.panelStartCol !== undefined &&
    geom.panelEndCol !== undefined &&
    geom.childColOffset !== undefined
      ? {
          totalCols: geom.totalCols,
          totalRows: geom.totalRows,
          side,
          enabled: reservedCols > 0,
          panelActive: reservedCols > 0,
          panelOpen: geom.open && reservedCols > 1,
          reservedCols,
          childCols: geom.childCols,
          childRows: barActive ? Math.max(0, geom.totalRows - 1) : geom.totalRows,
          panelRows: barActive ? Math.max(0, geom.totalRows - 1) : geom.totalRows,
          statusBarActive: barActive,
          statusBarRow: barActive ? geom.totalRows : undefined,
          panelStartCol: geom.panelStartCol,
          panelEndCol: geom.panelEndCol,
          childStartCol:
            geom.childCols > 0 ? (side === "left" ? reservedCols + 1 : 1) : 0,
          childEndCol:
            geom.childCols > 0 ? (side === "left" ? geom.totalCols : geom.childCols) : 0,
          childColOffset: geom.childColOffset,
        }
      : computePanelGeometry({
          totalCols: geom.totalCols,
          totalRows: geom.totalRows,
          panelWidth: reservedCols,
          side,
          enabled: reservedCols > 0,
          open: reservedCols > 0,
          statusBarActive: barActive,
          collapsedStripSupported: reservedCols > 0,
        });
  if (isOuterColInPanel(resolved, event.x)) {
    return { zone: "panel", forwardToCli: false };
  }
  return {
    zone: "cli",
    forwardToCli: opts.cliMouseEnabled,
    childX: outerColToChildCol(resolved, event.x),
  };
}

/**
 * Transcode an outer SGR mouse event to the child CLI's negotiated mouse
 * reporting mode and encoding (PANEL:381, :386; r2:662). Returns undefined
 * when the child did not subscribe to this event class or coordinates cannot
 * be represented in the target encoding.
 */
export function transcodeSgrMouseForChild(
  event: SgrMouseEvent,
  mode: MouseTrackingMode | null,
  encoding: MouseEncoding,
): string | undefined {
  if (mode === null) return undefined;
  const isMotion = (event.button & 32) !== 0;
  const isDragMotion = isMotion && (event.button & 3) !== 3;
  if (mode === 9) {
    if (event.release || event.wheel || isMotion) return undefined;
  } else if (mode === 1000) {
    if (isMotion) return undefined;
  } else if (mode === 1002) {
    if (isMotion && !isDragMotion) return undefined;
  }

  if (encoding === "sgr" || encoding === "sgr-pixel") {
    return `\x1b[<${event.button};${event.x};${event.y}${event.release ? "m" : "M"}`;
  }
  const rawBtn = event.release ? (event.button & ~3) | 3 : event.button;
  if (encoding === "urxvt") {
    return `\x1b[${rawBtn + 32};${event.x};${event.y}M`;
  }
  if (encoding === "utf8") {
    if (event.x < 1 || event.y < 1 || event.x > 2015 || event.y > 2015) {
      return undefined;
    }
    return `\x1b[M${String.fromCodePoint(rawBtn + 32, event.x + 32, event.y + 32)}`;
  }
  // Legacy X10 / normal 3-byte encoding (coordinates 1..223)
  if (event.x < 1 || event.y < 1 || event.x > 223 || event.y > 223) {
    return undefined;
  }
  return `\x1b[M${String.fromCharCode(rawBtn + 32, event.x + 32, event.y + 32)}`;
}

type PanelStdout = {
  columns?: number;
  rows?: number;
  write(chunk: string): boolean;
};

/** A mouse event forwarded to the child, with the encoding it was sent in. */
export type RightPanelForwardedMouse = Readonly<{
  button: number;
  x: number;
  y: number;
  release: boolean;
  wheel: boolean;
  motion: boolean;
  mode: MouseTrackingMode;
  encoding: MouseEncoding;
}>;

export type RightPanelHandleResult = Readonly<{
  consumed: boolean;
  forward?: string;
  forwardBytes?: Buffer;
  actions: RightPanelAction[];
  /** Forwarded mouse events, so a held press can be released at a switch (S1). */
  forwardedMouse?: RightPanelForwardedMouse[];
}>;

/**
 * Content shown in place of the list while present (station cards and the
 * draft recovery view, S1). It owns every panel-focus key: nothing typed while
 * it is up reaches the list or a session.
 */
export interface RightPanelOverlay {
  render(width: number, rows: number): readonly string[];
  handleKey(event: PanelInputEvent): boolean;
  detach?(): void;
  handleWheel?(deltaRows: number): boolean;
  /** 0-based row inside the overlay viewport. */
  handleClick?(row: number): boolean;
}

export type RightPanelHandleInputOptions = Readonly<{
  cliMouseEnabled: boolean;
  readOnlyMain?: boolean;
  cliMouseMode?: MouseTrackingMode | null;
  cliMouseEncoding?: MouseEncoding;
  bracketedPasteEnabled?: boolean;
  kittyKeyboardEnabled?: boolean;
  statusBarActive?: boolean;
  /** The session zone shows a local view (history): its mouse is never the session's. */
  localMain?: boolean;
  /** True when a cell of the session zone (0-based) holds a link (pane link fix). */
  sessionLinkAt?: (row: number, col: number) => boolean;
}>;

/**
 * Emoji drawn on two columns by terminals (East Asian Width W) below the CJK
 * block (inc5-4 B): counted wide so a panel row never spills into the session.
 */
const WIDE_EMOJI_BMP: ReadonlyArray<readonly [number, number]> = [
  [0x231a, 0x231b], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f],
  [0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be],
  [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd],
  [0x2705, 0x2705], [0x270a, 0x270b], [0x2728, 0x2728], [0x274c, 0x274c],
  [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50],
  [0x2b55, 0x2b55], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf], [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a], [0x1f200, 0x1f2ff],
];

/** Emoji variation selector: the glyph before it is drawn as an emoji. */
const EMOJI_VARIATION_SELECTOR = 0xfe0f;

function isWideCodePoint(cp: number): boolean {
  if (cp >= 0x231a && cp <= 0x2b55) {
    for (const [lo, hi] of WIDE_EMOJI_BMP) if (cp >= lo && cp <= hi) return true;
  }
  if (cp >= 0x1f004 && cp < 0x1f300) {
    for (const [lo, hi] of WIDE_EMOJI_BMP) if (cp >= lo && cp <= hi) return true;
  }
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

/**
 * Display-column width matching F6 `terminalDisplayColumns` (`status-projection.ts`),
 * ignoring ANSI CSI sequences, combining marks (`\p{Mark}`), and C0/C1 controls.
 */
export function panelDisplayColumns(text: string): number {
  let visible = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\x1b" && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length && text.charCodeAt(j) >= 0x20 && text.charCodeAt(j) <= 0x3f) {
        j += 1;
      }
      if (j < text.length && text.charCodeAt(j) >= 0x40 && text.charCodeAt(j) <= 0x7e) {
        i = j + 1;
        continue;
      }
    }
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const raw = text.slice(i, i + step);
    if (cp === EMOJI_VARIATION_SELECTOR) {
      // Counted as one more column: some terminals widen the emoji before it.
      visible += 1;
      i += step;
      continue;
    }
    if (
      cp < 0x20 ||
      (cp >= 0x7f && cp <= 0x9f) ||
      /\p{Mark}/u.test(raw)
    ) {
      i += step;
      continue;
    }
    visible += isWideCodePoint(cp) ? 2 : 1;
    i += step;
  }
  return visible;
}

/**
 * Fit text (which may include ANSI SGR escape sequences, wide CJK glyphs, and
 * combining marks) to exact visible display columns matching F6 accounting:
 * truncate with "…" if wider, pad with spaces if narrower.
 */
function truncateFit(text: string, width: number, padRight: boolean): string {
  if (width <= 0) return "";
  type Token = { raw: string; cols: number; isAnsi: boolean; isMark: boolean };
  const tokens: Token[] = [];
  let visible = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\x1b" && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length && text.charCodeAt(j) >= 0x20 && text.charCodeAt(j) <= 0x3f) {
        j += 1;
      }
      if (j < text.length && text.charCodeAt(j) >= 0x40 && text.charCodeAt(j) <= 0x7e) {
        tokens.push({ raw: text.slice(i, j + 1), cols: 0, isAnsi: true, isMark: false });
        i = j + 1;
        continue;
      }
    }
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const raw = text.slice(i, i + step);
    const isMark = cp !== EMOJI_VARIATION_SELECTOR && /\p{Mark}/u.test(raw);
    const cols =
      cp === EMOJI_VARIATION_SELECTOR
        ? 1
        : cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || isMark
          ? 0
          : isWideCodePoint(cp)
            ? 2
            : 1;
    tokens.push({ raw, cols, isAnsi: false, isMark });
    visible += cols;
    i += step;
  }
  if (visible <= width) {
    return padRight ? text + " ".repeat(width - visible) : text;
  }
  const limit = Math.max(0, width - 1);
  let out = "";
  let used = 0;
  let hasAnsi = false;
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]!;
    if (tok.isAnsi) {
      out += tok.raw;
      hasAnsi = true;
      continue;
    }
    if (tok.isMark) {
      // Attach combining mark only if its base character was emitted.
      if (used > 0) out += tok.raw;
      continue;
    }
    if (used + tok.cols > limit) break;
    out += tok.raw;
    used += tok.cols;
  }
  if (hasAnsi) out += "\x1b[0m";
  if (width >= 1) {
    out += "…";
    used += 1;
  }
  if (padRight && used < width) out += " ".repeat(width - used);
  return out;
}

/**
 * Columns of the open panel (inc5-4 B): its content and the one-column
 * vertical separator on the session side. A collapsed strip has none.
 */
export function panelColumns(geom: PanelGeometry): {
  contentStart: number;
  contentWidth: number;
  separatorCol: number | undefined;
} {
  const width = geom.reservedCols;
  if (!geom.panelOpen || width < 2) {
    return { contentStart: geom.panelStartCol, contentWidth: width, separatorCol: undefined };
  }
  return geom.side === "left"
    ? { contentStart: geom.panelStartCol, contentWidth: width - 1, separatorCol: geom.panelEndCol }
    : { contentStart: geom.panelStartCol + 1, contentWidth: width - 1, separatorCol: geom.panelStartCol };
}

function truncate(text: string, width: number): string {
  return truncateFit(text, width, true);
}

/** Reason ids treated as canonical here; any other id, `portfolio-closed` included, is handled as a raw plan code. */
const RESTORABLE_CANONICAL_REASONS: ReadonlySet<string> = new Set([
  "launch",
  "launch-cap",
  "resume-argv-unverified",
  "unresolved-conversation",
  "dual-host",
  "unknown-view",
  "stopped-by-owner",
]);

/**
 * A restorable row worth a line of its own: it offers a relaunch gesture, a
 * relaunch is queued, running or failed on it, or it names a known session
 * with a catalogued motif. Everything else is a transcript scan the plan
 * could not classify: no gesture, ever.
 */
export function isUsefulRestorableRow(row: RightPanelRestorableRow): boolean {
  if (row.relaunch !== undefined) return true;
  if (row.state === "queued" || row.state === "launching" || row.state === "failed") return true;
  return RESTORABLE_CANONICAL_REASONS.has(row.reason);
}

/** Motif and state of a restorable row, as painted between its parentheses. */
function restorableRowDetail(row: RightPanelRestorableRow): string {
  // A launch row carries no motif: its state is the detail. Every other row
  // shows its motif with its file state.
  const rawMotif = row.reason === "launch" ? undefined : (row.reasonText ?? row.reason);
  const motif =
    row.stopOutcome === "effect.unknown"
      ? rawMotif !== undefined
        ? `${rawMotif} · effet inconnu`
        : "effet inconnu"
      : rawMotif;
  const state = row.stateText ?? row.state;
  // NB-14: an empty state text paints the motif alone (a capped row outside
  // --lazy never claims to be deferred while it waits; B-10: the file states
  // still paint once it runs).
  // B-11: once the file owns the row (row.state beyond deferred: queued,
  // launching, settled), the state paints BEFORE the motif so truncation at
  // narrow widths keeps the state visible. A failure must never read as a
  // neutral motif. Deferred keeps the motif-first rendering (NB-14, --lazy).
  return motif === undefined || state === ""
    ? (motif ?? state)
    : row.state !== "deferred"
      ? `${state} · ${motif}`
      : `${motif} · ${state}`;
}

/**
 * One restorable row, `· label (detail)`. B-11: when the row overflows, the
 * label gives way first (ellipsis) so the state that leads the detail stays
 * readable; the separator column of the left panel (inc5-4) costs one column.
 */
function restorableRowLine(indent: string, row: RightPanelRestorableRow, width: number): string {
  const detail = restorableRowDetail(row);
  const full = `${indent}· ${row.label} (${detail})`;
  if (panelDisplayColumns(full) <= width) return full;
  // The state words that lead the detail, without their code in parentheses.
  const lead = (detail.split(" · ")[0] ?? detail).split(" (")[0] ?? detail;
  // indent, "· ", " (", the leading state, then ")" or the ellipsis.
  const room = width - panelDisplayColumns(indent) - 4 - panelDisplayColumns(lead) - 1;
  const labelCols = panelDisplayColumns(row.label);
  if (room < 2 || labelCols <= room) return full;
  return `${indent}· ${truncateFit(row.label, room, false)} (${detail})`;
}

export type RestorableGrouping = Readonly<{
  /** Rows shown one by one: those with a relaunch gesture first, in plan order. */
  useful: readonly RightPanelRestorableRow[];
  /** Gesture-less scans, one row per (label, detail), with a `×N` count. */
  archivedGroups: readonly RightPanelRestorableRow[];
  /** Number of rows folded into `archivedGroups`. */
  archivedCount: number;
}>;

/**
 * Sort the restorable rows of a tab for a human: what can be relaunched,
 * then what is known but blocked — and, apart, the gesture-less scans folded
 * by identical label and detail, the largest group first.
 */
export function groupRestorableRows(
  rows: readonly RightPanelRestorableRow[],
): RestorableGrouping {
  // The order never follows a transient state: a row keeps its place while
  // its relaunch is queued, runs and settles, so the cursor never slides
  // onto another session between two keystrokes.
  const rank = (row: RightPanelRestorableRow): number => (row.relaunch !== undefined ? 0 : 1);
  const useful = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => isUsefulRestorableRow(row))
    .sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index)
    .map(({ row }) => row);
  const groups = new Map<string, { first: RightPanelRestorableRow; count: number }>();
  let archivedCount = 0;
  for (const row of rows) {
    if (isUsefulRestorableRow(row)) continue;
    archivedCount += 1;
    const groupKey = `${row.label}\u0000${restorableRowDetail(row)}`;
    const group = groups.get(groupKey);
    if (group) group.count += 1;
    else groups.set(groupKey, { first: row, count: 1 });
  }
  const archivedGroups = [...groups.entries()]
    .map(([groupKey, group], index) => ({ groupKey, group, index }))
    .sort((a, b) => b.group.count - a.group.count || a.index - b.index)
    .map(({ groupKey, group }) => ({
      ...group.first,
      key: `group:${groupKey}`,
      label: group.count > 1 ? `${group.first.label} ×${group.count}` : group.first.label,
    }));
  return { useful, archivedGroups, archivedCount };
}

/** Station texts painted by the controller (the renderer falls back to English). */
export type RightPanelLabels = Readonly<{
  /** Help segments shown above the footer, most useful first. */
  hints?: readonly string[];
  /** Line that unfolds the gesture-less scans of a tab. */
  archivedHeader?: (count: number, groups: number) => string;
  /** Section header above the collapsible portfolio rows. */
  portfoliosHeader?: string;
}>;

function portfolioSessionCount(ws: RightPanelWorkspace): number {
  if (ws.sessionCount !== undefined) return ws.sessionCount;
  return (
    ws.sessions.length +
    (ws.restorable ?? []).filter(
      (r) => r.reason !== "unclassified-scan" && r.reason !== "per-project-scan-cap",
    ).length
  );
}

/** Canonical group key for a workspace (`id:<ULID>`, `title:<Title>`, or synthetic `view:other`). */
export function workspaceKeyOf(
  ws: Pick<RightPanelWorkspace, "groupKey" | "groupId" | "title">,
): string {
  if (ws.groupKey !== undefined && ws.groupKey.length > 0) return ws.groupKey;
  if (ws.groupId !== undefined && ws.groupId.length > 0) return `id:${ws.groupId}`;
  return `title:${ws.title}`;
}

/**
 * True when `ws` backs a real mutable `layout.groups` portfolio (`ARCH.md §1 L1.3`).
 * Synthetic views (`view:other`), unsupported schema versions, and read-only
 * invalid records never emit persistent `toggle-portfolio` actions.
 */
export function isPersistentPortfolioWorkspace(ws: RightPanelWorkspace): boolean {
  if (ws.unsupportedSchemaVersion !== undefined || ws.readOnlyReason !== undefined) {
    return false;
  }
  if (ws.isConfiguredGroup !== undefined) return ws.isConfiguredGroup;
  if (ws.groupKey !== undefined) {
    return ws.groupKey.startsWith("id:") || ws.groupKey.startsWith("title:");
  }
  return ws.title !== "other";
}

type TabHitSpan = Readonly<{ index: number; startCol: number; endCol: number }>;
type ResizeHitSpan = Readonly<{ delta: number; startCol: number; endCol: number }>;
type ViewHitSpan = Readonly<{ view: RightPanelView; startCol: number; endCol: number }>;
type PanelRowHit = RightPanelAction | { type: "toggle-stopped-fold"; nodeKey: string };
type RenderedListRow = Readonly<{
  text: string;
  hit?: PanelRowHit;
  foldHit?: RightPanelAction;
  foldCols?: Readonly<{ startCol: number; endCol: number }>;
  isSelected?: boolean;
}>;

export type RightPanelScopeInfo = Readonly<{
  kind: "portfolio" | "workspace" | "agent" | "subagent";
  label: string;
  groupKey: string;
  wsIndex: number;
  workspace?: string | undefined;
  sessionId?: string | undefined;
  id?: string | undefined;
}>;

type ResolvedScopeContext = Readonly<{
  info: RightPanelScopeInfo;
  delegationNote?: string | undefined;
  decisionScope?: ResolvedScopeContext | undefined;
  projectsInPortfolio: ReadonlySet<string>;
  workspaceNamesInPortfolio: ReadonlySet<string>;
  workspaceProjectsInScope: ReadonlySet<string>;
  sessionIds: ReadonlySet<string>;
  agentIds: ReadonlySet<string>;
  actorIds: ReadonlySet<string>;
  ownerMap: ReadonlyMap<string, ReadonlySet<string>>;
  portfolioWorkspaceOwners: ReadonlyMap<string, ReadonlySet<string>>;
}>;

type UnifiedAgentNode = Readonly<{
  agentKey: string;
  label: string;
  role: string;
  profile?: string | undefined;
  status: RightPanelSessionStatus;
  sessionId?: string | undefined;
  convId?: string | undefined;
  project?: string | undefined;
  workspace?: string | undefined;
  tags: readonly string[];
  elsewhere: boolean;
  extraRows: readonly RightPanelExtraRow[];
  delegatedChildren: readonly RightPanelDelegatedChild[];
  delegatedNames?: readonly string[] | undefined;
  delegatedDegraded: boolean;
  delegatedDegradedReason?: string | undefined;
  session?: RightPanelSession | undefined;
  sessionIndex?: number | undefined;
  pin?: RightPanelPinnedRow | undefined;
}>;

type RepoBranch = Readonly<{
  key: string;
  name: string;
  expanded: boolean;
  projects: ReadonlySet<string>;
  agents: readonly UnifiedAgentNode[];
  seat?: RightPanelConductorSeat | undefined;
}>;

/**
 * True when the lane is still named by the raw-hash fallback the snapshot recorded.
 * A name someone did choose (a pin label) never matches, so it is never replaced.
 */
function fallbackLabel(agent: UnifiedAgentNode): boolean {
  return agent.session?.laneFallback !== undefined && agent.label === agent.session.laneFallback;
}

function conductorHasChildren(agent: UnifiedAgentNode, repo: RepoBranch): boolean {
  return repo.agents.length > 1 || agent.delegatedChildren.length > 0 || agent.extraRows.length > 0;
}

function isConductor(agent: UnifiedAgentNode): boolean {
  return agent.role === "conductor" || agent.role === "control";
}

function hasLiveSession(agent: UnifiedAgentNode): boolean {
  return agent.sessionId !== undefined ||
    (agent.pin?.activeElsewhere !== undefined && agent.pin.activeElsewhere.source !== "unknown");
}

function hasActiveChild(agent: UnifiedAgentNode): boolean {
  // Extra rows carry no lifecycle state, so keep them reachable from the repo.
  return agent.extraRows.length > 0 || agent.delegatedChildren.some((child) =>
    child.state !== "failed" && child.state !== "done" && child.state !== "cancelled");
}

function isStoppedLane(agent: UnifiedAgentNode): boolean {
  const { pin, session } = agent;
  const status = session?.status ?? pin?.status ?? agent.status;
  const role = normalizeDisplayRole(pin?.role) ?? agent.role;
  if (hasLiveSession(agent) || pin?.activeElsewhere || status === "running" || status === "waiting" ||
      pin?.state === "launching" || pin?.state === "queued" || role === "control" || hasActiveChild(agent)) return false;
  if (role === "conductor" && pin?.state === "failed" && (pin.relaunch || pin.ownerRestart?.state === "ready")) return false;
  return pin !== undefined || session?.stoppedByOwner === true;
}

type TreeEntry =
  | Readonly<{
      nodeKey: string;
      kind: "portfolio";
      wsIndex: number;
      groupKey: string;
      explicitGroupKey?: string | undefined;
      title: string;
      displayTitle: string;
      depth: number;
      expanded: boolean;
      isPersistent: boolean;
      permanent?: boolean | undefined;
      unsupportedSchemaVersion?: number | undefined;
      readOnlyReason?: string | undefined;
    }>
  | Readonly<{
      nodeKey: string;
      kind: "portfolio-note";
      wsIndex: number;
      groupKey: string;
      text: string;
      tone: "dim" | "warn";
    }>
  | Readonly<{
      nodeKey: string;
      kind: "workspace";
      wsIndex: number;
      groupKey: string;
      workspaceName: string;
      repo: RepoBranch;
    }>
  | Readonly<{
      nodeKey: string;
      kind: "agent";
      wsIndex: number;
      groupKey: string;
      explicitGroupKey?: string | undefined;
      tab: string;
      hasWorkspaceParent: boolean;
      agent: UnifiedAgentNode;
      delegatedExpanded: boolean;
      repo?: RepoBranch | undefined;
    }>
  | Readonly<{
      nodeKey: string;
      kind: "extra";
      wsIndex: number;
      groupKey: string;
      parentAgentKey: string;
      sessionId: string;
      hasWorkspaceParent: boolean;
      extra: RightPanelExtraRow;
      pinFoldKey?: string;
    }>
  | Readonly<{
      nodeKey: string;
      kind: "subagent";
      wsIndex: number;
      groupKey: string;
      parentSessionId: string;
      parentAgentKey: string;
      hasWorkspaceParent: boolean;
      child: RightPanelDelegatedChild;
      workspaceName?: string | undefined;
    }>
  | Readonly<{
      nodeKey: string;
      kind: "stopped-fold";
      wsIndex: number;
      groupKey: string;
      repo: RepoBranch;
      text: string;
      hiddenNodeKeys: readonly string[];
    }>
  | Readonly<{
      nodeKey: string;
      kind: "restorable-expander";
      wsIndex: number;
      groupKey: string;
      tab: string;
      header: string;
      expanded: boolean;
    }>
  | Readonly<{
      nodeKey: string;
      kind: "restorable-archive";
      wsIndex: number;
      groupKey: string;
      tab: string;
      header: string;
      expanded: boolean;
    }>
  | Readonly<{
      nodeKey: string;
      kind: "restorable";
      wsIndex: number;
      groupKey: string;
      row: RightPanelRestorableRow;
      rowIndex: number;
      indent: string;
    }>;

function isTreeEntrySelectable(entry: TreeEntry): boolean {
  return entry.kind !== "portfolio-note" && !(entry.kind === "subagent" && isWebjobOrigin(entry.child.origin));
}

function pinStatusAndTags(pin: RightPanelPinnedRow): {
  status: RightPanelSessionStatus;
  tags: string[];
} {
  const isOwnerStopped =
    pin.stoppedByOwner === true || pin.reason === "stopped-by-owner";
  const status: RightPanelSessionStatus =
    pin.sessionId !== undefined
      ? (pin.status ?? "running")
      : pin.activeElsewhere !== undefined
        ? "running"
        : isOwnerStopped
          ? "paused"
          : pin.state === "launching"
            ? "waiting"
            : pin.state === "failed"
              ? "failed"
              : "idle";
  const tags: string[] = [];
  if (isOwnerStopped) {
    tags.push("arrêt manuel");
  }
  if (pin.stopOutcome === "effect.unknown") {
    tags.push("effet inconnu");
  }
  if (pin.state === "launching") tags.push(pin.stateText ?? "relance en cours");
  else if (pin.state === "failed") tags.push(pin.stateText ?? "échec");
  else if (
    !isOwnerStopped &&
    pin.reason &&
    pin.sessionId === undefined &&
    pin.activeElsewhere === undefined &&
    pin.relaunch === undefined
  ) {
    tags.push(pin.reason);
  }
  return { status, tags };
}

function sessionTagsArray(session: RightPanelSession): string[] {
  const tags: string[] = [];
  if (session.draftRecovery && session.draftRecovery !== "none") {
    tags.push(session.draftRecovery === "saved-for-recovery" ? "récup" : session.draftRecovery);
  }
  if (session.draftCapability === "refused-no-draft-adapter") {
    tags.push("D:refus");
  }
  if (session.extraBadges) tags.push(...session.extraBadges);
  return tags;
}

function subagentStatusFromState(state: RightPanelDelegatedChild["state"]): RightPanelSessionStatus {
  if (state === "running") return "running";
  if (state === "pending" || state === "throttled") return "waiting";
  if (state === "failed") return "failed";
  return "idle";
}

/**
 * Track states that close an item (inc5-4 C): done, accepted, merged… and
 * cancelled, withdrawn… The Suivi tab lists them only behind its filter row.
 */
const CLOSED_TRACK_STATES: ReadonlySet<string> = new Set([
  "done",
  "accepted",
  "pass",
  "passed",
  "merged",
  "published",
  "closed",
  "completed",
  "complete",
  "resolved",
  "shipped",
  "released",
  "cancelled",
  "canceled",
  "withdrawn",
  "abandoned",
  "superseded",
  "obsolete",
  "rejected",
  "dropped",
  "wontfix",
]);

/** True when a Track item is done or cancelled (any of its state fields). */
export function isClosedTrackItem(item: RightPanelTrackItem): boolean {
  return [item.realization, item.status, item.stage].some(
    (value) => value !== undefined && CLOSED_TRACK_STATES.has(value.toLowerCase()),
  );
}

const trackBadgesFr: Readonly<Record<string, string>> = {
  accepted: "accepté",
  active: "actif",
  cancelled: "annulé",
  canceled: "annulé",
  blocked: "bloqué",
  brainstorm: "exploration",
  done: "fait",
  "in-progress": "en cours",
  merged: "fusionné",
  "not-started": "pas commencé",
  "not-qualified": "sans témoin",
  "on-track": "sur la voie",
  open: "ouvert",
  pass: "réussi",
  published: "publié",
  review: "revue",
  unforeseen: "dérive",
  waiting: "en attente",
  withdrawn: "retiré",
  working: "en cours",
};

function rowMarkColumns(mark: string): number {
  return /^[ -~]$/.test(mark) ? 1 : 2;
}

/**
 * Cells a sign can cover: a terminal may draw a text glyph such as `●` on two
 * cells, so the row always keeps two cells free for its status sign.
 */
const SIGN_MARK_COLUMNS = 2;

export function formatStatusRow(args: {
  panelStartCol: number;
  width: number;
  indent: string;
  foldSymbol?: string | undefined;
  reserveFold?: boolean | undefined;
  cliMark?: string | undefined;
  title: string;
  titleIdentifier?: string | undefined;
  duplicateTitle?: boolean | undefined;
  minTitleCols?: number | undefined;
  countSuffix?: string | undefined;
  tags: readonly string[];
  elsewhere?: boolean | undefined;
  sign: ReturnType<typeof stateSign> | undefined;
  rowSgr: string;
  glyphStyle: RightPanelGlyphStyle;
}): { text: string; foldEndRelCol: number } {
  const {
    panelStartCol,
    width,
    indent,
    foldSymbol,
    reserveFold,
    cliMark,
    title,
    titleIdentifier,
    duplicateTitle,
    minTitleCols = 2,
    countSuffix = "",
    tags,
    elsewhere,
    sign,
    rowSgr,
    glyphStyle,
  } = args;
  const monochrome = glyphStyle.monochrome;
  const applySgr = (text: string, ansi: string): string =>
    monochrome || !ansi ? text : `${ansi}${text}\x1b[0m`;

  const { icons, labels } = iconizeRowTags(tags, glyphStyle);
  let rightIcons = icons.map((icon) => ({
    ...icon,
    width: rowMarkColumns(icon.plain),
    col: 0 as number,
  }));
  const cliMarkWidth = cliMark ? rowMarkColumns(cliMark) : 0;
  const foldStr = foldSymbol ? `${foldSymbol} ` : reserveFold ? "  " : "";
  let prefix = indent + foldStr;
  const tail = `${countSuffix}${labels.length > 0 ? ` [${labels.join(",")}]` : ""}`;
  const minGap = 1;
  const rightWidth = () => {
    const marksWidth = rightIcons.reduce((sum, icon) => sum + icon.width, cliMarkWidth);
    return marksWidth + (marksWidth > 0 ? 2 : 1) + SIGN_MARK_COLUMNS;
  };
  const availableLeft = () => width - minGap - rightWidth();
  const availableTitle = (suffix: string) =>
    availableLeft() - panelDisplayColumns(prefix + suffix);

  const requiredTitleCols = Math.max(minTitleCols, titleIdentifier?.length ?? 0);
  if (rightIcons.length > 1 && availableTitle("") < Math.max(4, titleIdentifier?.length ?? 0)) {
    rightIcons = rightIcons.slice(0, 1);
  }
  if (titleIdentifier) prefix = indent.slice(0, Math.max(0, indent.length + availableTitle("") - titleIdentifier.length)) + foldStr;
  const suffix = [tail, countSuffix].find((candidate) => availableTitle(candidate) >= requiredTitleCols) ?? "";
  const titleWidth = Math.max(0, availableTitle(suffix));
  let fittedTitle = truncateFit(title, titleWidth, false);
  if (titleIdentifier && (duplicateTitle || panelDisplayColumns(title) > titleWidth)) {
    const identitySuffix = ` · ${titleIdentifier}`;
    const nameWidth = titleWidth - panelDisplayColumns(identitySuffix);
    fittedTitle = nameWidth > 0
      ? truncateFit(title, nameWidth, false) + identitySuffix
      : titleIdentifier;
  }
  const leftText = truncateFit(`${prefix}${fittedTitle}${suffix}`, Math.max(0, availableLeft()), false);
  const leftStyle = rowSgr + (elsewhere ? "\x1b[2m" : "");
  const usedCols = panelDisplayColumns(leftText);
  const gap = Math.max(minGap, width - usedCols - rightWidth());
  // Paint clears the row first. Position each mark and the sign absolutely:
  // VTE can draw a two-cell grapheme while advancing only one cell.
  const signCol = panelStartCol + width - 1;
  let markCol = signCol + SIGN_MARK_COLUMNS - rightWidth();
  for (const icon of rightIcons) {
    icon.col = markCol;
    markCol += icon.width;
  }
  return {
    text:
      applySgr(leftText + " ".repeat(gap), leftStyle) +
      rightIcons.map((icon) => `\x1b[${icon.col}G${icon.styled}`).join("") +
      (cliMark ? `\x1b[${markCol}G${cliMark}` : "") +
      `\x1b[${signCol}G${sign?.styled ?? applySgr(" ", rowSgr)}`,
    foldEndRelCol: foldSymbol ? panelDisplayColumns(prefix) - 1 : 0,
  };
}

/**
 * Paint a row from absolute columns: segments are placed at their own column,
 * then the text runs on from there, and `rest` is cut to the cells left
 * before `reserved`. A mark whose advance the cursor reports short (VTE draws
 * a two-cell glyph and advances one) never shifts what follows it.
 */
export function paintFromColumns(
  panelStartCol: number,
  width: number,
  segments: ReadonlyArray<{ text: string; col: number }>,
  rest: string,
  reserved: number,
): string {
  let text = "";
  let next = panelStartCol;
  for (const segment of segments) {
    text += `\x1b[${segment.col}G${segment.text}`;
    next = segment.col + panelDisplayColumns(segment.text);
  }
  const room = Math.max(0, panelStartCol + width - reserved - next);
  return text + truncateFit(rest, room, false);
}

function decisionListMatchForAgent(
  d: RightPanelDecision,
  agentIds: ReadonlySet<string>,
): boolean {
  if (d.sessionId && agentIds.has(d.sessionId)) return true;
  if (d.agentId && agentIds.has(d.agentId)) return true;
  if (d.actorIds && d.actorIds.some((a) => agentIds.has(a))) return true;
  return false;
}

/** Most severe level of the decisions attributed to these actor ids. */
function strongestLevelForActors(
  decisions: readonly RightPanelDecision[],
  actorIds: ReadonlySet<string>,
): RightPanelDecisionLevel | undefined {
  return strongestDecisionLevel(decisions.filter((d) => decisionListMatchForAgent(d, actorIds)));
}

function filterScopedItems<
  T extends {
    sessionId?: string | undefined;
    agentId?: string | undefined;
    actorIds?: readonly string[] | undefined;
    project?: string | undefined;
    workspace?: string | undefined;
    portfolioKey?: string | undefined;
  },
>(items: readonly T[], ctx: ResolvedScopeContext): T[] {
  return items.filter((item) => {
    if (item.portfolioKey && item.portfolioKey !== ctx.info.groupKey) {
      return false;
    }
    const itemActors = [
      ...(item.sessionId ? [item.sessionId] : []),
      ...(item.agentId ? [item.agentId] : []),
      ...(item.actorIds ?? []),
    ];
    if (ctx.info.kind === "agent" || ctx.info.kind === "subagent") {
      if (itemActors.some((id) => ctx.actorIds.has(id))) return true;
      return false;
    }
    // Portfolio or Workspace scope: reject items explicitly owned ONLY by another portfolio.
    if (item.project) {
      const owners = ctx.ownerMap.get(item.project);
      if (owners && !owners.has(ctx.info.groupKey)) {
        return false;
      }
    }
    if (ctx.info.kind === "workspace") {
      if (itemActors.some((id) => ctx.sessionIds.has(id))) return true;
      if (item.project && ctx.workspaceProjectsInScope.has(item.project)) return true;
      if (
        !item.project &&
        item.workspace &&
        ctx.info.workspace &&
        formatWorkspaceRepoName(item.workspace) === ctx.info.workspace
      ) {
        const wsOwners = ctx.portfolioWorkspaceOwners.get(ctx.info.workspace);
        if (!wsOwners || wsOwners.has(ctx.info.groupKey)) return true;
      }
      if (
        item.project &&
        ctx.info.workspace &&
        formatWorkspaceRepoName(item.project) === ctx.info.workspace &&
        ctx.projectsInPortfolio.has(item.project)
      ) {
        return true;
      }
      return false;
    }
    // Portfolio scope
    if (itemActors.some((id) => ctx.sessionIds.has(id))) return true;
    if (item.project && ctx.projectsInPortfolio.has(item.project)) return true;
    if (!item.project && item.workspace) {
      const normWs = formatWorkspaceRepoName(item.workspace);
      if (ctx.workspaceNamesInPortfolio.has(normWs)) return true;
    }
    return false;
  });
}

function filterScopedDegraded(
  entries: readonly RightPanelProjectDecisionsDegraded[],
  ctx: ResolvedScopeContext,
): RightPanelProjectDecisionsDegraded[] {
  return entries.filter((entry) => {
    const owners = ctx.ownerMap.get(entry.project);
    if (owners && !owners.has(ctx.info.groupKey)) return false;
    if (ctx.info.kind === "workspace") {
      if (ctx.workspaceProjectsInScope.has(entry.project)) return true;
      return (
        ctx.info.workspace !== undefined &&
        formatWorkspaceRepoName(entry.project) === ctx.info.workspace &&
        ctx.projectsInPortfolio.has(entry.project)
      );
    }
    if (ctx.info.kind === "agent" || ctx.info.kind === "subagent") {
      // An agent/subagent belongs to its parent project/workspace: show unavailable if its project store failed.
      return (
        ctx.workspaceProjectsInScope.has(entry.project) ||
        ctx.projectsInPortfolio.has(entry.project)
      );
    }
    return ctx.projectsInPortfolio.has(entry.project);
  });
}

export class RightPanelController {
  readonly #stdout: PanelStdout;
  readonly #side: PanelSide;
  readonly #fixedWidth: number;
  /** Station: proportional width while nobody chose one by hand. */
  readonly #autoWidth: boolean;
  /** Station: `+`/`-` and the footer buttons resize the panel. */
  readonly #resizable: boolean;
  /** Width chosen by hand (keys, footer buttons, or the station state). */
  #userWidth: number | undefined;
  /** Station: one click on a line activates it (attach keeps two clicks). */
  readonly #clickActivates: boolean;
  /** Station: fold the gesture-less scans of the restorable section. */
  readonly #groupRestorable: boolean;
  /** Station: show collapsible portfolio open/close rows. */
  readonly #showPortfolios: boolean;
  /** Read-only lazy consultation mode: tree of layout.groups in order with pinned sessions. */
  readonly #consultationMode: boolean;
  readonly #monochrome: boolean;
  readonly #labels: RightPanelLabels;
  readonly #parser = new PanelInputParser();
  readonly #onOpen: (() => void) | undefined;
  readonly #onSelectionChange: (() => void) | undefined;
  readonly #restoreChildState: (() => string) | undefined;
  readonly #isStatusBarActive: (() => boolean) | undefined;
  readonly #glyphWidthOracle: RightPanelGlyphWidthOracle | undefined;
  /** Level pill and row icons: colored emoji, or ANSI dot / ASCII fallback (inc5-6). */
  readonly #glyphStyle: RightPanelGlyphStyle;
  /** QA-5 inc 8: the recurring expiry sweep, present only while the pane runs. */
  readonly #webjobSweep: { root: string; options: Omit<ConstructorParameters<typeof PaneWebjobSweeper>[0], "root"> };
  #webjobSweeper: PaneWebjobSweeper | undefined;
  #webLanes: { atMs: number; lines: readonly string[] } | undefined;
  #snapshot: RightPanelSnapshot;
  #open = false;
  #focus = false;
  #barSelectionActive = false;
  view: RightPanelView = "decisions";
  #bottomView: "decisions" | "track" = "decisions";
  activeTabIndex = 0;
  #selectedSession = 0;
  #selectedDecision = 0;
  #selectedBottomIndex = 0;
  #sessionScrollOffset = 0;
  #decisionScrollOffset = 0;
  #bottomScrollOffset = 0;
  #lastViewportRows = 1;
  #lastTopViewportRows = 1;
  #lastBottomViewportRows = 1;
  #lastTotalListRows = 0;
  #lastTotalBottomRows = 0;
  #focusZone: "tree" | "bottom" = "tree";
  #expandedDelegatedSessions = new Set<string>();
  /** Parents whose counter row of closed children is open (panel-internal, never persisted). */
  #openChildFolds = new Set<string>();
  /** Collapsed workspace keys (`${groupKey}\u0000${workspaceName}`); unfolded by default. */
  #collapsedWorkspaces = new Set<string>();
  /** S2: expanded restorable sections, by groupKey. */
  #expandedRestorable = new Set<string>();
  /** Tabs whose gesture-less scans are unfolded (folded by default). */
  #expandedArchive = new Set<string>();
  /** Consultation mode: in-memory expand/collapse overrides per groupKey (read-only). */
  #consultationExpandedGroups = new Map<string, boolean>();
  /** Stable identity of selected tree node so async hydration never shifts/overwrites selection (`ARCH.md §3`). */
  #selectedNodeKey: string | undefined;
  #treeCursor = 0;
  readonly #laneIdentifiers = new Map<string, string>();
  /** Last painted geometry, used to clear freed columns on shrink/collapse/hide. */
  #lastPaintedGeometry: PanelGeometry | undefined;
  /** Last painted panel frame: a refresh that changes nothing writes nothing. */
  #lastPaintedFrame: string | undefined;
  #resizeHitSpans: ResizeHitSpan[] = [];
  #foldHitMap = new Map<number, { startCol: number; endCol: number; action: RightPanelAction }>();
  /**
   * S2: cursor in the restorable section of the tab (`undefined` = among the
   * live sessions; `-1` = on the expander; `>= 0` = on a restorable row).
   */
  #selectedRestorable: number | undefined;
  /** Cursor index in the portfolio list section (`undefined` when elsewhere). */
  #selectedPortfolio: number | undefined;
  #slashPrompt: string | undefined;
  #notice: string | undefined;
  #portfolioWriteError: string | undefined;
  #hitRows = new Map<number, PanelRowHit>();
  #overlay: RightPanelOverlay | undefined;
  /** Selected extra row of the selected session, when the cursor is on one. */
  #selectedExtra: string | undefined;
  #tabHitSpans: TabHitSpan[] = [];
  #viewHitSpans: ViewHitSpan[] = [];
  #viewFooterRow: number | undefined;
  #modeBarRow: number | undefined;
  #resizeFooterRow: number | undefined;
  /** Share of the panel height given to the bottom zone (20–50 %). */
  #bottomPercent: number = RIGHT_PANEL_BOTTOM_DEFAULT_PERCENT;
  /** Row of the draggable separator between the tree and the bottom zone. */
  #dividerRow: number | undefined;
  #lastPanelRows = 0;
  #lastFooterRows = 0;
  /** Separator drag in progress; `motion` = button-motion reporting enabled by the panel. */
  #bottomDrag: { motion: boolean } | undefined;
  /** Suivi: done and cancelled items listed after the others (off by default). */
  #showClosedTrack = false;
  /** Drag of the vertical separator (panel width) in progress (inc5-4 B). */
  #widthDrag: { motion: boolean } | undefined;
  /** Selection drag in the session zone; `motion` as for the separators. */
  #sessionDrag: { motion: boolean; cancelled?: boolean } | undefined;
  /**
   * Ctrl+click on a link of a session that reads the mouse: the press was
   * kept from the session, so are its motions and its release.
   */
  #linkClick: { x: number; y: number; cancelled: boolean; motion: boolean } | undefined;

  constructor(opts: {
    stdout: PanelStdout;
    snapshot: RightPanelSnapshot;
    /** Dock side (`"left"` default per ARCH.md §2/§3 L4). */
    side?: PanelSide;
    width?: number;
    /** Size the panel from the terminal width when `width` is absent. */
    autoWidth?: boolean;
    /** Width chosen by hand in an earlier run (wins over the automatic one). */
    userWidth?: number;
    /** Bottom-zone share chosen by hand in an earlier run (20–50 %). */
    bottomPercent?: number;
    resizable?: boolean;
    clickActivates?: boolean;
    groupRestorable?: boolean;
    showPortfolios?: boolean;
    consultationMode?: boolean;
    monochrome?: boolean;
    env?: NodeJS.ProcessEnv;
    labels?: RightPanelLabels;
    onOpen?: () => void;
    onSelectionChange?: () => void;
    restoreChildState?: () => string;
    isStatusBarActive?: () => boolean;
    glyphWidthOracle?: RightPanelGlyphWidthOracle;
    /** Colored emoji for the level pill and icons (default: `resolvePanelEmoji`). */
    emoji?: boolean;
    /** QA-5 inc 8: the h2a root the pane sweeps. Absent means no sweep. */
    webjobsRoot?: string | undefined;
    /** A boot id or a reader of it; a reader is re-asked on every sweep tick. */
    bootId?: string | (() => string | undefined) | undefined;
    nowMs?: (() => number) | undefined;
    sweepWebjobs?: PaneWebjobSweep | undefined;
    refreshWebjobs?: PaneWebjobRefresher | undefined;
    onWebjobSweep?: ((root: string) => void) | undefined;
  }) {
    this.#stdout = opts.stdout;
    this.#side = opts.side === "right" ? "right" : DEFAULT_PANEL_SIDE;
    this.#snapshot = opts.snapshot;
    this.#fixedWidth = opts.width ?? RIGHT_PANEL_DEFAULT_WIDTH;
    this.#autoWidth = opts.width === undefined && opts.autoWidth === true;
    this.#resizable = opts.resizable === true;
    this.#userWidth =
      opts.userWidth !== undefined ? clampRightPanelUserWidth(opts.userWidth) : undefined;
    if (opts.bottomPercent !== undefined) {
      this.#bottomPercent = clampBottomPercent(opts.bottomPercent);
    }
    this.#clickActivates = opts.clickActivates === true;
    this.#groupRestorable = opts.groupRestorable === true;
    this.#showPortfolios = opts.showPortfolios === true;
    this.#consultationMode = opts.consultationMode === true;
    const effectiveEnv = opts.env ?? process.env;
    this.#monochrome =
      opts.monochrome !== undefined
        ? opts.monochrome
        : effectiveEnv.NO_COLOR !== undefined || effectiveEnv.TERM === "dumb";
    this.#labels = opts.labels ?? {};
    this.#onOpen = opts.onOpen;
    this.#onSelectionChange = opts.onSelectionChange;
    this.#restoreChildState = opts.restoreChildState;
    this.#isStatusBarActive = opts.isStatusBarActive;
    this.#glyphWidthOracle = opts.glyphWidthOracle;
    this.#glyphStyle = {
      emoji: opts.emoji ?? resolvePanelEmoji(effectiveEnv),
      monochrome: this.#monochrome,
      colors256: resolvePanelColors256(effectiveEnv),
      trueColor: /^(?:truecolor|24bit)$/i.test(effectiveEnv.COLORTERM ?? "") ||
        /direct|truecolor/i.test(effectiveEnv.TERM ?? ""),
    };
    const bootId = opts.bootId; /* a reader is re-asked on every tick */
    this.#webjobSweep = {
      root: opts.webjobsRoot ?? "",
      options: {
        nowMs: opts.nowMs ?? (() => Date.now()),
        ...(bootId === undefined ? {} : { bootId: typeof bootId === "function" ? bootId : () => bootId }),
        sweep: opts.sweepWebjobs,
        refresh: opts.refreshWebjobs,
        onSweep: opts.onWebjobSweep,
      },
    };
    this.#initDefaultNodeSelection();
    this.start();
  }

  /** Run the pane; the sweep ticks until `stop`/`close`/`dispose`. */
  start(): void {
    if (this.#webjobSweeper !== undefined || this.#webjobSweep.root === "") return;
    this.#webjobSweeper = new PaneWebjobSweeper({ root: this.#webjobSweep.root, ...this.#webjobSweep.options });
  }

  stop(): void { this.#webjobSweeper?.dispose(); this.#webjobSweeper = undefined; }

  /** Web lanes H2: a pure read of the shared ledger (any CLI), at most once per sweep interval. */
  #webLaneLines(): readonly string[] {
    const sweep = this.#webjobSweep;
    if (sweep === undefined || sweep.root === "") return [];
    const nowMs = sweep.options.nowMs();
    if (this.#webLanes === undefined || Math.abs(nowMs - this.#webLanes.atMs) >= PANE_WEBJOB_SWEEP_INTERVAL_MS) {
      this.#webLanes = { atMs: nowMs, lines: webLaneLines(projectWebLanes(foldWebjobs(sweep.root, { nowMs, bootId: undefined }), nowMs)) };
    }
    return this.#webLanes.lines;
  }

  side(): PanelSide {
    return this.#side;
  }

  /**
   * Current geometry from the single geometry function (`ARCH.md §3 L4`).
   * Supplies renderer placement, PTY size, mouse routing/encoding, CPR
   * translation, resize, and collapsed strip.
   */
  geometry(
    totalCols = this.#stdout.columns ?? 0,
    totalRows = this.#stdout.rows,
  ): PanelGeometry {
    const statusBarActive = this.#isStatusBarActive ? this.#isStatusBarActive() : true;
    return computePanelGeometry({
      totalCols,
      totalRows,
      panelWidth: this.#width,
      side: this.#side,
      enabled: true,
      open: this.#open,
      statusBarActive,
    });
  }

  /**
   * Current panel width. A width chosen by hand wins, then the proportional
   * one (station), then the fixed one. A hand-chosen width shrinks with the
   * terminal so the session keeps its minimum width.
   */
  get #width(): number {
    const totalCols = this.#stdout.columns ?? 0;
    if (this.#userWidth !== undefined) {
      const room = totalCols - RIGHT_PANEL_MIN_CHILD_COLS;
      return totalCols > 0 && room >= RIGHT_PANEL_MIN_WIDTH
        ? Math.min(this.#userWidth, room)
        : this.#userWidth;
    }
    return this.#autoWidth ? autoRightPanelWidth(totalCols) : this.#fixedWidth;
  }

  /** Width the panel takes when open, in columns. */
  width(): number {
    return this.#width;
  }

  /** Share of the panel height given to the Décisions/Suivi zone, in percent. */
  bottomPercent(): number {
    return this.#bottomPercent;
  }

  /**
   * Set the bottom-zone share (clamped to 20–50 %). The tree keeps its scroll
   * offset and its selected row stays visible. Returns whether it changed.
   */
  setBottomPercent(percent: number): boolean {
    const next = clampBottomPercent(percent);
    if (next === this.#bottomPercent) return false;
    this.#bottomPercent = next;
    const panelRows = this.#lastPanelRows > 0 ? this.#lastPanelRows : this.geometry().panelRows;
    if (panelRows > 0) {
      this.#lastTopViewportRows = this.#layoutRows(panelRows).topViewportRows;
      this.#ensureTreeSelectionVisible();
    }
    return true;
  }

  /**
   * Widen (`delta > 0`) or narrow the panel by hand. Returns the new width,
   * or undefined when the bound was already reached. The caller repaints the
   * session at its new width.
   */
  adjustWidth(delta: number): number | undefined {
    const totalCols = this.#stdout.columns ?? 0;
    const room = totalCols > 0 ? totalCols - RIGHT_PANEL_MIN_CHILD_COLS : RIGHT_PANEL_ADJUST_MAX_WIDTH;
    const max = Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(RIGHT_PANEL_ADJUST_MAX_WIDTH, room));
    const current = this.#width;
    const next = Math.min(max, Math.max(RIGHT_PANEL_MIN_WIDTH, current + delta));
    if (next === current) return undefined;
    this.#userWidth = next;
    return next;
  }

  isPaintActive(): boolean {
    const totalCols = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows ?? 0;
    if (totalCols <= 0 || totalRows < RIGHT_PANEL_MIN_ROWS) return false;
    return this.geometry(totalCols, totalRows).reservedCols > 0;
  }

  isOpen(): boolean {
    if (!this.#open) return false;
    const totalCols = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows;
    if (totalCols <= 0 && totalRows === undefined) return true;
    return this.geometry(totalCols, totalRows).panelOpen;
  }

  hasPanelFocus(): boolean {
    return this.isOpen() && this.#focus;
  }

  selectedSessionIndex(): number {
    return this.#selectedSession;
  }

  selectedDecisionIndex(): number {
    return this.#selectedDecision;
  }

  /** Extra row under the selected session the cursor is on, if any. */
  selectedExtraRowId(): string | undefined {
    return this.#selectedExtra;
  }

  /** Show or clear the overlay that replaces the list (cards, recovery view). */
  setOverlay(overlay: RightPanelOverlay | undefined): void {
    if (this.#overlay !== overlay) this.#overlay?.detach?.();
    this.#overlay = overlay;
    this.paint();
  }

  overlay(): RightPanelOverlay | undefined {
    return this.#overlay;
  }

  /**
   * Open or close without the toggle's focus rule: the station opens the panel
   * at launch while the keyboard stays on the CLI (r2 §2.3).
   */
  setOpen(open: boolean, opts: { focus?: boolean } = {}): boolean {
    if (open) {
      const totalCols = this.#stdout.columns ?? 0;
      if (totalCols > 0 && totalCols - this.#width < RIGHT_PANEL_MIN_CHILD_COLS) {
        this.#open = false;
        this.#focus = false;
        this.#barSelectionActive = false;
        return false;
      }
      const wasOpen = this.#open;
      this.#open = true;
      this.#focus = opts.focus === true;
      this.#barSelectionActive = this.#focus;
      if (!wasOpen) this.#onOpen?.();
      this.start();
      return true;
    }
    this.#open = false;
    this.#focus = false;
    this.#barSelectionActive = false;
    this.stop();
    return true;
  }

  /** Return the keyboard to the CLI; the panel stays as it is (r2 §2.3). */
  focusCli(): void {
    if (!this.#focus && !this.#barSelectionActive) return;
    this.#focus = false;
    this.#barSelectionActive = false;
    this.paint();
    this.#onSelectionChange?.();
  }

  /** Move the cursor to a session row (and its portfolio) without activating it. */
  selectSessionById(sessionId: string): boolean {
    const entries = this.#treeEntries();
    const match = entries.find(
      (e) =>
        e.kind === "agent" &&
        (e.agent.sessionId === sessionId || e.agent.agentKey === sessionId),
    );
    if (match && match.kind === "agent") {
      this.#selectTreeNode(match.nodeKey);
      this.paint();
      return true;
    }
    for (let tab = 0; tab < this.#snapshot.workspaces.length; tab += 1) {
      const ws = this.#snapshot.workspaces[tab]!;
      if (ws.open === false) continue;
      const index = ws.sessions.findIndex((session) => session.id === sessionId);
      if (index < 0) continue;
      this.activeTabIndex = tab;
      this.#selectedSession = index;
      this.#selectedRestorable = undefined;
      this.#selectedPortfolio = undefined;
      this.#selectedExtra = undefined;
      this.#ensureSelectedRowVisible();
      this.paint();
      return true;
    }
    return false;
  }

  /** Switch the active focus to the portfolio identified by canonical key, ULID, or title. */
  selectTabByKey(keyOrTitle: string): boolean {
    let index = this.#snapshot.workspaces.findIndex((ws) => workspaceKeyOf(ws) === keyOrTitle);
    if (index < 0) {
      index = this.#snapshot.workspaces.findIndex((ws) => ws.groupId === keyOrTitle);
    }
    if (index < 0) {
      index = this.#snapshot.workspaces.findIndex((ws) => ws.title === keyOrTitle);
    }
    if (index < 0) {
      index = this.#snapshot.workspaces.findIndex(
        (ws) => formatPortfolioDisplayTitle(ws.title) === keyOrTitle,
      );
    }
    if (index < 0) return false;
    const ws = this.#snapshot.workspaces[index]!;
    this.activeTabIndex = index;
    this.#selectedSession = 0;
    this.#selectedRestorable = undefined;
    this.#selectedPortfolio = index;
    this.#selectedExtra = undefined;
    this.#focusPortfolioNode(workspaceKeyOf(ws));
    this.#clampSelection();
    this.paint();
    return true;
  }

  /** Switch the active tab to the named portfolio, if present. */
  selectTabByTitle(title: string): boolean {
    return this.selectTabByKey(title);
  }

  /** Switch the bottom pane mode (`"decisions"` or `"track"`) without moving tree selection (`ARCH.md §3`). */
  setBottomView(mode: "decisions" | "track"): void {
    this.#bottomView = mode;
    this.view = mode;
    this.#selectedBottomIndex = 0;
    this.#bottomScrollOffset = 0;
    this.paint();
    this.#onSelectionChange?.();
  }

  bottomView(): "decisions" | "track" {
    return this.#bottomView;
  }

  /** Index of the selected row of the bottom list (Suivi items included). */
  selectedBottomIndex(): number {
    return this.#selectedBottomIndex;
  }

  selectedScope(): RightPanelScopeInfo | undefined {
    return this.#resolveSelectedScope()?.info;
  }

  viewFooterRow(): number | undefined {
    return this.#viewFooterRow;
  }

  resizeHitSpans(): readonly ResizeHitSpan[] {
    return this.#resizeHitSpans;
  }

  viewHitSpans(): readonly ViewHitSpan[] {
    return this.#viewHitSpans;
  }

  /**
   * Commit or clear a local tree expand/collapse override for `groupKey`.
   */
  setConsultationGroupOpen(groupKey: string, open: boolean | undefined): void {
    if (open === undefined) {
      this.#consultationExpandedGroups.delete(groupKey);
    } else {
      this.#consultationExpandedGroups.set(groupKey, open);
    }
    this.#clampSelection();
    this.paint();
  }

  setPortfolioWriteError(message: string | undefined): void {
    this.#portfolioWriteError = message;
    if (message !== undefined) this.paint();
  }

  scrollOffset(): number {
    return this.#getCurrentScrollOffset();
  }

  tabHitSpans(): readonly TabHitSpan[] {
    return this.#tabHitSpans;
  }

  /**
   * Delegated session names for the currently selected right-panel agent
   * (`PANEL §4.4`, L1). Returns `undefined` when panel is closed or deselected
   * so bottom-bar rendering restores the byte-identical count form.
   */
  selectedDelegatedNamesForBar(): readonly string[] | "unknown" | undefined {
    if (!this.isOpen() || !this.#barSelectionActive) {
      return undefined;
    }
    const entries = this.#treeEntries();
    const cur = entries[this.#treeCursor];
    if (cur && cur.kind === "agent") {
      if (cur.agent.delegatedNames && cur.agent.delegatedNames.length > 0) {
        return cur.agent.delegatedNames;
      }
      if (cur.agent.delegatedDegraded) return "unknown";
      if (cur.agent.delegatedNames !== undefined) return cur.agent.delegatedNames;
      if (cur.agent.delegatedChildren.length > 0) {
        return cur.agent.delegatedChildren.map((c) => c.label);
      }
      return undefined;
    }
    const session = this.#visibleActiveSessions()[this.#selectedSession];
    if (!session) return undefined;
    if (session.delegatedNames !== undefined && session.delegatedNames.length > 0) {
      return session.delegatedNames;
    }
    if (session.delegatedDegraded === true) {
      return "unknown";
    }
    if (session.delegatedNames !== undefined) {
      return session.delegatedNames;
    }
    return undefined;
  }

  clearSelection(): void {
    if (!this.#barSelectionActive) return;
    this.#barSelectionActive = false;
    this.#onSelectionChange?.();
    this.paint();
  }

  slashPrompt(): string | undefined {
    return this.#slashPrompt;
  }

  notice(): string | undefined {
    return this.#notice;
  }

  hasPendingEscape(): boolean {
    return this.#parser.hasPendingEscape();
  }

  /** End a local gesture and keep its remaining motion and release local. */
  cancelSessionDrag(holdRelease = false): void {
    if (this.#sessionDrag?.motion) this.#stdout.write(GESTURE_MOTION_END);
    if (this.#sessionDrag || holdRelease) this.#sessionDrag = { motion: false, cancelled: true };
  }

  statusBarMarker(): RightPanelBarMarkerState {
    return {
      enabled: true,
      lit: this.#snapshot.collapsedLit && !this.#snapshot.degraded,
      degraded: this.#snapshot.degraded,
      side: this.#side,
    };
  }

  setSnapshot(snapshot: RightPanelSnapshot): void {
    const prevWorkspaces = this.#snapshot.workspaces;
    const prevActive = prevWorkspaces[this.activeTabIndex];
    const prevActiveKey = prevActive ? workspaceKeyOf(prevActive) : undefined;
    const prevOpenByKey = new Map(
      prevWorkspaces.map((ws) => [workspaceKeyOf(ws), ws.open !== false]),
    );
    this.#snapshot = snapshot;
    for (const ws of snapshot.workspaces) {
      const key = workspaceKeyOf(ws);
      const nextOpen = ws.open !== false;
      const prevOpen = prevOpenByKey.get(key);
      const override = this.#consultationExpandedGroups.get(key);
      if (
        override !== undefined &&
        (override === nextOpen || (prevOpen !== undefined && prevOpen !== nextOpen))
      ) {
        this.#consultationExpandedGroups.delete(key);
      }
    }
    if (prevActiveKey !== undefined) {
      const preservedIdx = snapshot.workspaces.findIndex(
        (ws) => workspaceKeyOf(ws) === prevActiveKey,
      );
      if (preservedIdx >= 0) {
        this.activeTabIndex = preservedIdx;
      } else if (this.activeTabIndex >= snapshot.workspaces.length) {
        this.activeTabIndex = 0;
      }
    } else if (this.activeTabIndex >= snapshot.workspaces.length) {
      this.activeTabIndex = 0;
    }
    this.#clampSelection();
    this.#paintFrame(true);
    this.#onSelectionChange?.();
  }

  /**
   * Single source of truth for visible live sessions in the active tab
   * (`ARCH.md §1 L1.3`): a closed portfolio hides all its sessions.
   */
  #visibleActiveSessions(): readonly RightPanelSession[] {
    const ws = this.#snapshot.workspaces[this.activeTabIndex];
    if (!ws || ws.open === false) return [];
    if (ws.parentGroupId !== undefined && !this.#visiblePortfolioGroups().some(({ group }) => group === ws)) {
      return [];
    }
    return ws.sessions;
  }

  #styleSgr(text: string, ansi: string): string {
    return this.#monochrome || !ansi ? text : `${ansi}${text}\x1b[0m`;
  }

  #isPortfolioExpanded(ws: RightPanelWorkspace): boolean {
    if (ws.unsupportedSchemaVersion !== undefined || ws.readOnlyReason !== undefined) {
      return false;
    }
    const key = workspaceKeyOf(ws);
    const override = this.#consultationExpandedGroups.get(key);
    if (override !== undefined) return override;
    return ws.open !== false;
  }

  #portfolioHierarchy(): {
    roots: RightPanelWorkspace[];
    children: Map<RightPanelWorkspace, RightPanelWorkspace[]>;
  } {
    const groups = sortLayoutGroups(this.#snapshot.workspaces);
    const byId = new Map(groups.filter((g) => g.groupId !== undefined).map((g) => [g.groupId, g]));
    const parentOf = (group: RightPanelWorkspace) => {
      if (group.parentGroupId === undefined) return undefined;
      const parent = byId.get(group.parentGroupId);
      return parent?.readOnlyReason === undefined && parent?.unsupportedSchemaVersion === undefined
        ? parent : undefined;
    };
    const children = new Map<RightPanelWorkspace, RightPanelWorkspace[]>();
    const roots: RightPanelWorkspace[] = [];
    for (const group of groups) {
      const parent = parentOf(group);
      const ancestors = new Set([group]);
      let ancestor = parent;
      while (ancestor !== undefined && !ancestors.has(ancestor)) {
        ancestors.add(ancestor);
        ancestor = parentOf(ancestor);
      }
      // A missing parent or a cycle leaves the group accessible at the root.
      if (parent === undefined || ancestor !== undefined) {
        roots.push(group);
      } else {
        const siblings = children.get(parent) ?? [];
        siblings.push(group);
        children.set(parent, siblings);
      }
    }
    return { roots, children };
  }

  #visiblePortfolioGroups({ roots, children } = this.#portfolioHierarchy()): Array<{ group: RightPanelWorkspace; depth: number }> {
    const visible: Array<{ group: RightPanelWorkspace; depth: number }> = [];
    const visit = (group: RightPanelWorkspace, depth: number): void => {
      visible.push({ group, depth });
      if (this.#isPortfolioExpanded(group)) {
        for (const child of children.get(group) ?? []) visit(child, depth + 1);
      }
    };
    for (const root of roots) visit(root, 0);
    return visible;
  }

  #ownershipIndexes(): {
    ownerMap: Map<string, Set<string>>;
    portfolioWorkspaceOwners: Map<string, Set<string>>;
  } {
    const ownerMap = new Map<string, Set<string>>();
    const portfolioWorkspaceOwners = new Map<string, Set<string>>();
    const addOwner = (project: string, groupKey: string): void => {
      let set = ownerMap.get(project);
      if (!set) {
        set = new Set<string>();
        ownerMap.set(project, set);
      }
      set.add(groupKey);
      const repo = formatWorkspaceRepoName(project);
      if (repo) {
        let wsSet = portfolioWorkspaceOwners.get(repo);
        if (!wsSet) {
          wsSet = new Set<string>();
          portfolioWorkspaceOwners.set(repo, wsSet);
        }
        wsSet.add(groupKey);
      }
    };
    for (const ws of this.#snapshot.workspaces) {
      const groupKey = workspaceKeyOf(ws);
      for (const m of ws.members ?? []) {
        addOwner(m, groupKey);
      }
      for (const s of ws.sessions) {
        if (s.project) addOwner(s.project, groupKey);
      }
      for (const p of ws.pinned ?? []) {
        if (p.project) addOwner(p.project, groupKey);
      }
    }
    return { ownerMap, portfolioWorkspaceOwners };
  }

  #collectAgentsForWorkspace(ws: RightPanelWorkspace): UnifiedAgentNode[] {
    // inc5-5 (gaps 1 and 3): pins stay under their portfolio. A live session
    // that runs a pin is drawn on the pin row only, whichever workspace the
    // session was grouped under.
    const liveById = new Map<string, RightPanelSession>();
    const pinnedSessionIds = new Set<string>();
    for (const other of this.#snapshot.workspaces) {
      for (const s of other.sessions) if (!liveById.has(s.id)) liveById.set(s.id, s);
      for (const p of other.pinned ?? []) if (p.sessionId !== undefined) pinnedSessionIds.add(p.sessionId);
    }
    ws.sessions.forEach((s) => liveById.set(s.id, s));

    const agents: UnifiedAgentNode[] = [];
    const seenSessionIds = new Set<string>(pinnedSessionIds);
    const pinnedList = ws.pinned ?? [];
    if (this.#consultationMode || pinnedList.length > 0) {
      pinnedList.forEach((pin) => {
        const live = pin.sessionId !== undefined ? liveById.get(pin.sessionId) : undefined;
        if (pin.sessionId !== undefined) seenSessionIds.add(pin.sessionId);
        const { status: pinStatus, tags: pinTags } = pinStatusAndTags(pin);
        const mergedStatus = live ? live.status : pinStatus;
        const mergedTags = live ? [...new Set([...sessionTagsArray(live), ...pinTags])] : pinTags;
        // inc5-5 (gap 1): the pin placement wins over the live session cwd.
        const proj = pin.project ?? live?.project;
        const workspace = pin.workspace ?? (pin.project ? formatWorkspaceRepoName(pin.project) : live?.workspace) ??
          (proj ? formatWorkspaceRepoName(proj) : undefined);
        const role =
          normalizeDisplayRole(pin.role) ?? normalizeDisplayRole(live?.role) ?? DEFAULT_AGENT_ROLE;
        const children = live?.delegatedChildren ?? pin.delegatedChildren ?? [];
        const delegatedNames =
          live?.delegatedNames ??
          (children.length > 0 ? children.map((c) => c.label) : undefined);
        agents.push({
          agentKey: pin.convId,
          label: live?.mission || pin.label.trim() || "Mission inconnue",
          role,
          profile: normalizeDisplayProfile(pin.profile) ?? normalizeDisplayProfile(live?.profile),
          status: mergedStatus,
          sessionId: live?.id ?? pin.sessionId,
          convId: pin.convId,
          project: proj,
          workspace: workspace || undefined,
          tags: mergedTags,
          elsewhere: live?.controlledElsewhere === true ||
            pin.controlledElsewhere === true || pin.activeElsewhere !== undefined,
          extraRows: [...(live?.extraRows ?? []), ...(live?.identityDetails ?? [])],
          delegatedChildren: children,
          delegatedNames,
          delegatedDegraded: (live?.delegatedDegraded ?? pin.delegatedDegraded) === true,
          delegatedDegradedReason: live?.delegatedDegradedReason ?? pin.delegatedDegradedReason,
          session: live,
          pin,
        });
      });
    }

    ws.sessions.forEach((s, sessionIndex) => {
      if (seenSessionIds.has(s.id)) return;
      const proj = s.project;
      const workspace =
        s.workspace ?? (proj ? formatWorkspaceRepoName(proj) : undefined);
      const role = normalizeDisplayRole(s.role) ?? DEFAULT_AGENT_ROLE;
      const children = s.delegatedChildren ?? [];
      const stopTags = !s.stoppedByOwner ? []
        : ["arrêt manuel", ...(s.stopOutcome === "effect.unknown" ? ["effet inconnu"] : [])];
      agents.push({
        agentKey: s.id,
        convId: s.convId,
        label: s.mission || s.label.trim() || "Mission inconnue",
        role,
        profile: normalizeDisplayProfile(s.profile),
        status: s.stoppedByOwner ? "paused" : s.status,
        sessionId: s.stoppedByOwner ? undefined : s.id,
        project: proj,
        workspace: workspace || undefined,
        tags: [...sessionTagsArray(s), ...stopTags],
        elsewhere: s.stoppedByOwner ? false : s.controlledElsewhere === true,
        extraRows: [...(s.extraRows ?? []), ...(s.identityDetails ?? [])],
        delegatedChildren: children,
        delegatedNames:
          s.delegatedNames ??
          (children.length > 0 ? children.map((c) => c.label) : undefined),
        delegatedDegraded: s.delegatedDegraded === true,
        delegatedDegradedReason: s.delegatedDegradedReason,
        session: s,
        sessionIndex,
      });
    });

    return agents;
  }

  #treeEntries(hierarchy = this.#portfolioHierarchy()): TreeEntry[] {
    const entries: TreeEntry[] = [];
    const { ownerMap } = this.#ownershipIndexes();
    this.#visiblePortfolioGroups(hierarchy).forEach(({ group: ws, depth }) => {
      const wsIndex = this.#snapshot.workspaces.indexOf(ws);
      const groupKey = workspaceKeyOf(ws);
      const explicitGroupKey = ws.groupKey;
      const displayTitle = formatPortfolioDisplayTitle(ws.title);
      const isPersistent = isPersistentPortfolioWorkspace(ws);
      const expanded = this.#isPortfolioExpanded(ws);

      entries.push({
        nodeKey: `portfolio:${groupKey}`,
        kind: "portfolio",
        wsIndex,
        groupKey,
        ...(explicitGroupKey !== undefined ? { explicitGroupKey } : {}),
        title: ws.title,
        displayTitle,
        depth,
        expanded,
        isPersistent,
        ...(ws.permanent === true ? { permanent: true } : {}),
        ...(ws.unsupportedSchemaVersion !== undefined
          ? { unsupportedSchemaVersion: ws.unsupportedSchemaVersion }
          : {}),
        ...(ws.readOnlyReason !== undefined ? { readOnlyReason: ws.readOnlyReason } : {}),
      });

      if (!expanded || ws.unsupportedSchemaVersion !== undefined || ws.readOnlyReason !== undefined) {
        return;
      }

      const collected = this.#collectAgentsForWorkspace(ws);
      const seats = new Map<string, RightPanelConductorSeat>();
      const seatKeysByProject = new Map<string, string>();
      const seatKeysBySession = new Map<string, string>();
      for (const seat of ws.conductorSeats ?? []) {
        const key = seat.project === undefined ? seat.workspace : `project:\u0000${seat.project}`;
        seats.set(key, seat);
        if (seat.project !== undefined) seatKeysByProject.set(seat.project, key);
        for (const alias of seat.projectAliases ?? []) seatKeysByProject.set(alias, key);
        for (const id of seat.cwdSessionIds ?? []) seatKeysBySession.set(id, key);
      }
      const projectBranch = (workspace: string, project?: string): string => {
        if (project === undefined) return workspace;
        const key = seatKeysByProject.get(project);
        if (key === undefined) return workspace;
        const seat = seats.get(key)!;
        return project !== seat.project || workspace === seat.workspace || workspace === formatWorkspaceRepoName(project)
          ? key : workspace;
      };
      const seatHolders = new Map<string, UnifiedAgentNode>();
      const seatSessionIds = new Set<string>();
      const seatHolderRows = new Set<UnifiedAgentNode>();
      for (const [key, seat] of seats) {
        if (!seat.sessionId || !seat.conductor) continue;
        const existing = collected.find((agent) => agent.sessionId === seat.sessionId &&
          (agent.pin?.project === undefined || (seat.project === undefined
            ? agent.workspace === seat.workspace : seatKeysByProject.get(agent.pin.project) === key)));
        const session = existing?.session ?? this.#snapshot.workspaces
          .flatMap((group) => group.sessions).find((row) => row.id === seat.sessionId && !row.stoppedByOwner);
        seatSessionIds.add(seat.sessionId);
        if (existing) seatHolderRows.add(existing);
        seatHolders.set(key, {
          agentKey: seat.sessionId,
          label: session?.mission || session?.label || seat.conductor,
          status: session?.status ?? "running",
          tags: session ? sessionTagsArray(session) : [],
          elsewhere: session?.controlledElsewhere === true,
          extraRows: [],
          delegatedChildren: [],
          delegatedDegraded: false,
          ...existing,
          role: "conductor",
          session,
          sessionId: seat.sessionId,
          workspace: seat.workspace,
          project: seat.project ?? existing?.project,
        });
      }
      const agents = collected.filter((agent) => !seatHolderRows.has(agent));
      const projectsByWsName = new Map<string, Set<string>>();
      const addProjectMapping = (wsName: string, project?: string): void => {
        let set = projectsByWsName.get(wsName);
        if (!set) {
          set = new Set<string>();
          projectsByWsName.set(wsName, set);
        }
        if (project) set.add(project);
      };
      for (const m of ws.members ?? []) {
        const wsName = formatWorkspaceRepoName(m);
        if (wsName) addProjectMapping(projectBranch(wsName, m), m);
      }

      const agentsByWs = new Map<string, UnifiedAgentNode[]>();
      const ungroupedAgents: UnifiedAgentNode[] = [];
      const conductorScopes = new Set(agents.filter(isConductor).flatMap((agent) => agent.workspace ?? []));
      for (const seat of seats.values()) conductorScopes.add(seat.workspace);
      const attachedLaneScopes = new Set<string>();
      for (const ag of agents) {
        const cwdBranch = ag.sessionId === undefined || ag.pin?.project !== undefined
          ? undefined : seatKeysBySession.get(ag.sessionId);
        if (cwdBranch !== undefined) {
          const arr = agentsByWs.get(cwdBranch) ?? [];
          arr.push({ ...ag, workspace: seats.get(cwdBranch)!.workspace });
          agentsByWs.set(cwdBranch, arr);
          continue;
        }
        if (ag.workspace) {
          const workspace = ag.workspace;
          const workingScope = ag.session?.scope;
          let scope = workspace;
          if (workingScope !== undefined && !isConductor(ag)) {
            let nearest = "";
            for (const parent of conductorScopes) {
              if (ag.pin?.project !== undefined && parent !== workspace && !parent.startsWith(`${workspace}/`)) continue;
              if (parent.length > nearest.length &&
                  (workingScope === parent || workingScope.startsWith(`${parent}/`))) nearest = parent;
            }
            scope = nearest || workspace;
          }
          const key = projectBranch(scope, ag.project);
          if (scope !== workspace) attachedLaneScopes.add(projectBranch(workspace, ag.project));
          addProjectMapping(key, ag.project);
          const arr = agentsByWs.get(key) ?? [];
          const branchWorkspace = seats.get(key)?.workspace ?? scope;
          arr.push(branchWorkspace === workspace ? ag : { ...ag, workspace: branchWorkspace });
          agentsByWs.set(key, arr);
        } else {
          ungroupedAgents.push(ag);
        }
      }

      // Include configured workspace nodes that have Track decisions/items
      // targeting that workspace even when zero agents are present (`ARCH.md §3` test #4).
      const portfolioProjectSet = new Set<string>();
      for (const m of ws.members ?? []) portfolioProjectSet.add(m);
      for (const ag of agents) {
        if (ag.project) portfolioProjectSet.add(ag.project);
      }
      const wsNamesWithTrackActivity = new Set<string>();
      const inspectTrackWorkspace = (item: {
        project?: string | undefined;
        workspace?: string | undefined;
      }): void => {
        if (item.project) {
          const owners = ownerMap.get(item.project);
          if (owners && !owners.has(groupKey)) return;
          if (portfolioProjectSet.has(item.project)) {
            const name = formatWorkspaceRepoName(item.project);
            if (name) wsNamesWithTrackActivity.add(projectBranch(name, item.project));
          }
          return;
        }
        if (item.workspace) {
          const name = formatWorkspaceRepoName(item.workspace);
          if (projectsByWsName.has(name)) wsNamesWithTrackActivity.add(name);
        }
      };
      for (const d of this.#snapshot.decisions) inspectTrackWorkspace(d);
      for (const ti of this.#snapshot.trackItems ?? []) inspectTrackWorkspace(ti);

      const orderedWsNames: string[] = [];
      const seenWsNames = new Set<string>();
      const pushWsName = (name: string): void => {
        if (!name || seenWsNames.has(name)) return;
        seenWsNames.add(name);
        orderedWsNames.push(name);
      };
      // ARCH.md §3 (a): portfolio > workspace > agents > sub-agents.
      // EVERY configured workspace has its line, even without a session, so
      // a project of the portfolio is always visible; orphans with a resolved
      // project/workspace are attached below so no agent ever appears
      // directly under its portfolio.
      for (const m of ws.members ?? []) {
        pushWsName(projectBranch(formatWorkspaceRepoName(m), m));
      }
      // ARCH.md §3 (a): attach orphans only when the portfolio declares workspaces.
      // Groups without members (legacy fixtures) keep flat agents to preserve
      // existing navigation; real portfolios (with members) never show flat agents
      // because resolvePinnedRowsForGroup already assigns project/workspace.
      if ((ws.members ?? []).length > 0) {
        for (const agent of ungroupedAgents) {
          const derived = projectBranch(formatWorkspaceRepoName(agent.project ?? agent.workspace ?? ""), agent.project);
          const fallback = derived || orderedWsNames[0];
          if (!fallback) continue;
          if (!seenWsNames.has(fallback)) {
            pushWsName(fallback);
          }
          if (agent.project) addProjectMapping(fallback, agent.project);
          else if (agent.workspace) addProjectMapping(fallback, agent.workspace);
          const arr = agentsByWs.get(fallback) ?? [];
          if (!arr.includes(agent)) arr.push(agent);
          agentsByWs.set(fallback, arr);
        }
      }
      for (const name of agentsByWs.keys()) {
        pushWsName(name);
      }
      for (const name of seats.keys()) pushWsName(name);
      for (const name of wsNamesWithTrackActivity) {
        pushWsName(name);
      }

      const emitAgentNode = (
        agent: UnifiedAgentNode,
        hasWorkspaceParent: boolean,
        repo?: RepoBranch,
      ): void => {
        const delegKey = agent.sessionId ?? agent.agentKey;
        const hasSubagents = agent.delegatedChildren.length > 0;
        const delegExpanded = hasSubagents &&
          (repo?.expanded ?? this.#expandedDelegatedSessions.has(delegKey));
        entries.push({
          nodeKey: `agent:${groupKey}:${agent.agentKey}`,
          kind: "agent",
          wsIndex,
          groupKey,
          ...(explicitGroupKey !== undefined ? { explicitGroupKey } : {}),
          tab: ws.title,
          hasWorkspaceParent,
          agent,
          delegatedExpanded: delegExpanded,
          repo,
        });
        if (repo?.expanded === false) return;
        // A `whenSelected` row stays listed while the cursor is on its agent
        // OR on one of these rows: walking onto it must not remove it (the
        // keyboard would then activate whatever row slid under the cursor).
        const showExtraSelected =
          this.#selectedNodeKey === `agent:${groupKey}:${agent.agentKey}` ||
          (this.#selectedNodeKey?.startsWith(`extra:${groupKey}:${agent.agentKey}:`) ?? false);
        for (const extra of agent.extraRows) {
          if (extra.whenSelected === true && !showExtraSelected) continue;
          entries.push({
            nodeKey: `extra:${groupKey}:${agent.agentKey}:${extra.id}`,
            kind: "extra",
            wsIndex,
            groupKey,
            parentAgentKey: agent.agentKey,
            sessionId: delegKey,
            hasWorkspaceParent,
            extra,
          });
        }
        if (delegExpanded) {
          for (const child of agent.delegatedChildren) {
            if (seatSessionIds.has(child.sessionId ?? child.id)) continue;
            if (child.folded === true && !this.#openChildFolds.has(delegKey)) continue;
            entries.push({
              nodeKey: `subagent:${groupKey}:${delegKey}:${child.id}`,
              kind: "subagent",
              wsIndex,
              groupKey,
              parentSessionId: delegKey,
              parentAgentKey: agent.agentKey,
              hasWorkspaceParent,
              child,
              workspaceName: agent.workspace,
            });
          }
        }
      };

      for (const key of orderedWsNames) {
        const agents = agentsByWs.get(key) ?? [];
        const seat = seats.get(key);
        const workspace = seat?.workspace ?? key;
        const projects = projectsByWsName.get(key) ?? new Set<string>();
        if (seat?.project) projects.add(seat.project);
        const wsName = seat?.project && (seat.project === `${workspace}/${workspace}` ||
          orderedWsNames.some(other => other !== key && (seats.get(other)?.workspace ?? other) === workspace))
          ? seat.project : workspace;
        if (!seat && agents.length === 0 && attachedLaneScopes.has(key) && !wsNamesWithTrackActivity.has(key)) continue;
        const isDeclaredConductor = (agent: UnifiedAgentNode): boolean =>
          ws.managerConvId !== undefined && agent.convId === ws.managerConvId;
        const seatHolder = seatHolders.get(key);
        const unknownSeat = seat !== undefined && seatHolder === undefined;
        const isConductorPin = (agent: UnifiedAgentNode): boolean => agent.pin !== undefined && agent.role === "conductor";
        const candidates = agents.filter(unknownSeat ? isConductorPin : isConductor);
        const liveCandidates = candidates.filter(hasLiveSession);
        const eligible = liveCandidates.length > 0 ? liveCandidates : candidates;
        let elected: UnifiedAgentNode | undefined;
        if (!seatHolder) {
          for (const { targetWorkspaceId, agentRef, assignmentRef } of ws.workspaceAssignments ?? []) {
            if (targetWorkspaceId === null || (targetWorkspaceId !== wsName && !projects.has(targetWorkspaceId))) continue;
            elected = eligible.find(({ convId, agentKey }) =>
              convId === agentRef || convId === assignmentRef || agentKey === agentRef || agentKey === assignmentRef,
            );
            if (elected) break;
          }
          elected ??= eligible[0];
        }
        const selectedOwner = seat ? seatHolder : elected;
        const conflictTag = "conflit de conduite";
        const owner = !seat && selectedOwner && liveCandidates.length > 1
          ? { ...selectedOwner, tags: [...selectedOwner.tags, conflictTag] }
          : selectedOwner;
        const visiblePin = unknownSeat ? elected : undefined;
        const collapseKey = `${groupKey}\u0000${key}`;
        const repo: RepoBranch = {
          key,
          name: wsName,
          expanded: !this.#collapsedWorkspaces.has(collapseKey),
          projects,
          seat,
          agents: [...(seat && owner ? [owner] : []), ...agents.flatMap((agent) => {
            if (agent === selectedOwner && owner) return [owner];
            if (unknownSeat || !isConductor(agent)) return [agent];
            const live = hasLiveSession(agent);
            if (agent.role === "control" && !live) return [agent];
            if (!live && owner?.session?.unmanaged === true && agent.pin === undefined &&
                !isDeclaredConductor(agent) && !hasActiveChild(agent)) return [];
            return [{
              ...agent,
              role: DEFAULT_AGENT_ROLE,
              tags: [...agent.tags, live ? conflictTag : "ancienne conversation"],
            }];
          })],
        };
        if (owner) {
          emitAgentNode(owner, true, repo);
        } else {
          entries.push({
            nodeKey: `workspace:${groupKey}:${key}`,
            kind: "workspace",
            wsIndex,
            groupKey,
            workspaceName: wsName,
            repo,
          });
        }
        if (visiblePin) emitAgentNode(visiblePin, true);
        if (repo.expanded) {
          const stopped: UnifiedAgentNode[] = [];
          for (const agent of repo.agents) {
            if (agent === owner || agent === visiblePin) continue;
            const pin = agent.pin;
            if (pin?.convId && pin.convId === owner?.pin?.previousConvId && owner.sessionId && owner.role === "conductor" &&
                !owner.session?.unmanaged && !owner.pin.cached && pin.role === "conductor" && pin.state === "failed" &&
                pin.code === "exit-nonzero" && !agent.sessionId && !pin.activeElsewhere && !pin.cached &&
                !ws.sessions.some(s => s.convId === pin.convId) &&
                !pin.stoppedByOwner && pin.reason !== "stopped-by-owner") {
              const pinFoldKey = `previous:${collapseKey}:${pin.convId}`;
              const open = this.#openChildFolds.has(pinFoldKey);
              entries.push({ kind: "extra", nodeKey: pinFoldKey, pinFoldKey, wsIndex, groupKey,
                parentAgentKey: owner.agentKey, sessionId: owner.sessionId, hasWorkspaceParent: true,
                extra: { id: pinFoldKey, text: `${open ? "▾" : "▸"} 1 ancienne conversation`, activatable: true } });
              if (!open) continue;
            } else if ((!isDeclaredConductor(agent) || (unknownSeat && isConductorPin(agent))) && isStoppedLane(agent)) {
              stopped.push(agent);
              continue;
            }
            emitAgentNode(agent, true);
          }
          if (stopped.length > 0) {
            const pinFoldKey = `stopped:${collapseKey}`;
            const open = this.#openChildFolds.has(pinFoldKey);
            const label = stopped.length === 1 ? "conversation arrêtée" : "conversations arrêtées";
            entries.push({
              kind: "stopped-fold", nodeKey: pinFoldKey, wsIndex, groupKey, repo,
              text: `${open ? "▾" : "▸"} ${stopped.length} ${label}`,
              hiddenNodeKeys: open ? [] : stopped.map((agent) => `agent:${groupKey}:${agent.agentKey}`),
            });
            if (open) for (const agent of stopped) emitAgentNode(agent, true);
          }
        }
      }

      // Legacy groups without declared workspaces keep flat agents to preserve
      // existing navigation; portfolios with members never use this path because
      // every agent already carries project/workspace from resolvePinnedRowsForGroup.
      {
        const attached = new Set<UnifiedAgentNode>();
        for (const arr of agentsByWs.values()) {
          for (const ag of arr) attached.add(ag);
        }
        for (const agent of ungroupedAgents) {
          if (!attached.has(agent)) emitAgentNode(agent, false);
        }
      }

      const restorable = ws.restorable ?? [];
      if (agents.length === 0 && seats.size === 0 && wsNamesWithTrackActivity.size === 0 && restorable.length === 0) {
        if (ws.hydrationState === "unavailable") {
          entries.push({
            nodeKey: `note:${groupKey}:unavailable`,
            kind: "portfolio-note",
            wsIndex,
            groupKey,
            text: `  ! indisponible (${ws.unavailableReason ?? "raison inconnue"})`,
            tone: "warn",
          });
        } else if (ws.loaded === false || ws.hydrationState === "loading") {
          entries.push({
            nodeKey: `note:${groupKey}:loading`,
            kind: "portfolio-note",
            wsIndex,
            groupKey,
            text: "  …",
            tone: "dim",
          });
        } else if (ws.hydrationState === "empty" || this.#consultationMode || this.#showPortfolios) {
          entries.push({
            nodeKey: `note:${groupKey}:empty`,
            kind: "portfolio-note",
            wsIndex,
            groupKey,
            text: "  (vide)",
            tone: "dim",
          });
        }
      }

      if (restorable.length > 0) {
        const restExp = this.#expandedRestorable.has(groupKey);
        const restHeader = ws.restorableHeader ?? `${restorable.length} restorable`;
        entries.push({
          nodeKey: `restorable-expander:${groupKey}`,
          kind: "restorable-expander",
          wsIndex,
          groupKey,
          tab: ws.title,
          header: restHeader,
          expanded: restExp,
        });
        if (restExp) {
          const grouped = this.#groupRestorable ? groupRestorableRows(restorable) : undefined;
          if (grouped === undefined) {
            restorable.forEach((row, rowIndex) => {
              entries.push({
                nodeKey: `restorable:${groupKey}:${row.key}`,
                kind: "restorable",
                wsIndex,
                groupKey,
                row,
                rowIndex,
                indent: "    ",
              });
            });
          } else {
            grouped.useful.forEach((row, rowIndex) => {
              entries.push({
                nodeKey: `restorable:${groupKey}:${row.key}`,
                kind: "restorable",
                wsIndex,
                groupKey,
                row,
                rowIndex,
                indent: "    ",
              });
            });
            if (grouped.archivedCount > 0) {
              const archOpen = this.#expandedArchive.has(groupKey);
              const archText =
                this.#labels.archivedHeader?.(
                  grouped.archivedCount,
                  grouped.archivedGroups.length,
                ) ?? `${grouped.archivedCount} without a relaunch gesture`;
              entries.push({
                nodeKey: `restorable-archive:${groupKey}`,
                kind: "restorable-archive",
                wsIndex,
                groupKey,
                tab: ws.title,
                header: archText,
                expanded: archOpen,
              });
              if (archOpen) {
                grouped.archivedGroups.forEach((row, gIdx) => {
                  entries.push({
                    nodeKey: `restorable:${groupKey}:${row.key}`,
                    kind: "restorable",
                    wsIndex,
                    groupKey,
                    row,
                    rowIndex: grouped.useful.length + gIdx,
                    indent: "      ",
                  });
                });
              }
            }
          }
        }
      }
    });

    return entries;
  }

  #resolveSelectedScope(): ResolvedScopeContext | undefined {
    const entries = this.#treeEntries();
    if (entries.length === 0) return undefined;
    const selected = entries[this.#treeCursor] ?? entries[0]!;
    return this.#scopeForEntry(selected, entries);
  }

  #portfolioScope(
    ws: RightPanelWorkspace,
    wsIndex: number,
    agents: readonly UnifiedAgentNode[],
    ownership = this.#ownershipIndexes(),
  ): ResolvedScopeContext {
    const projectsInPortfolio = new Set<string>();
    const workspaceNamesInPortfolio = new Set<string>();
    const portfolioSessionIds = new Set<string>();
    for (const m of ws.members ?? []) {
      projectsInPortfolio.add(m);
      const rn = formatWorkspaceRepoName(m);
      if (rn) workspaceNamesInPortfolio.add(rn);
    }
    for (const ag of agents) {
      if (ag.project) {
        projectsInPortfolio.add(ag.project);
        const rn = formatWorkspaceRepoName(ag.project);
        if (rn) workspaceNamesInPortfolio.add(rn);
      }
      if (ag.workspace) workspaceNamesInPortfolio.add(ag.workspace);
      if (ag.sessionId) portfolioSessionIds.add(ag.sessionId);
      if (ag.convId) portfolioSessionIds.add(ag.convId);
      portfolioSessionIds.add(ag.agentKey);
      for (const ch of ag.delegatedChildren) {
        portfolioSessionIds.add(ch.id);
        if (ch.sessionId) portfolioSessionIds.add(ch.sessionId);
      }
    }
    return {
      info: {
        kind: "portfolio",
        label: formatPortfolioDisplayTitle(ws.title),
        groupKey: workspaceKeyOf(ws),
        wsIndex,
      },
      projectsInPortfolio,
      workspaceNamesInPortfolio,
      workspaceProjectsInScope: projectsInPortfolio,
      sessionIds: portfolioSessionIds,
      agentIds: portfolioSessionIds,
      actorIds: portfolioSessionIds,
      ...ownership,
    };
  }

  /** Scope of any tree entry (the same rules as the selected node's scope). */
  #scopeForEntry(
    selected: TreeEntry,
    entries: readonly TreeEntry[],
  ): ResolvedScopeContext | undefined {
    const ws = this.#snapshot.workspaces[selected.wsIndex];
    if (!ws) return undefined;
    const groupKey = selected.groupKey;
    const portfolioScope = this.#portfolioScope(ws, selected.wsIndex, this.#collectAgentsForWorkspace(ws));
    const { projectsInPortfolio, workspaceNamesInPortfolio, ownerMap, portfolioWorkspaceOwners } = portfolioScope;
    const repo = selected.kind === "workspace" || selected.kind === "agent" || selected.kind === "stopped-fold"
      ? selected.repo : undefined;
    let repoScope: ResolvedScopeContext | undefined;
    if (repo) {
      const wsProjectsInScope = new Set(repo.projects);
      if (repo.seat?.project === undefined) {
        for (const p of projectsInPortfolio) {
          if (formatWorkspaceRepoName(p) === repo.name) wsProjectsInScope.add(p);
        }
      }
      const wsSessionIds = new Set<string>();
      for (const ag of repo.agents) {
        wsSessionIds.add(ag.agentKey);
        if (ag.sessionId) wsSessionIds.add(ag.sessionId);
        if (ag.convId) wsSessionIds.add(ag.convId);
        for (const ch of ag.delegatedChildren) {
          wsSessionIds.add(ch.id);
          if (ch.sessionId) wsSessionIds.add(ch.sessionId);
        }
      }
      repoScope = {
        info: {
          kind: "workspace",
          label: repo.name,
          groupKey,
          wsIndex: selected.wsIndex,
          workspace: repo.name,
        },
        projectsInPortfolio,
        workspaceNamesInPortfolio,
        workspaceProjectsInScope: wsProjectsInScope,
        sessionIds: wsSessionIds,
        agentIds: new Set(),
        actorIds: wsSessionIds,
        ownerMap,
        portfolioWorkspaceOwners,
      };
    }
    if (selected.kind === "workspace" || selected.kind === "stopped-fold") return repoScope;

    if (selected.kind === "agent" || selected.kind === "extra") {
      const targetAgentKey =
        selected.kind === "agent" ? selected.agent.agentKey : selected.parentAgentKey;
      const agEntry = entries.find(
        (e): e is Extract<TreeEntry, { kind: "agent" }> =>
          e.kind === "agent" && e.groupKey === groupKey && e.agent.agentKey === targetAgentKey,
      );
      const ag = agEntry?.agent;
      // The scope names the lane exactly as its row does: a fallback lane is shown
      // under the identifier allocated for it, never under the hash it fell back to.
      const laneId = ag !== undefined && fallbackLabel(ag)
        ? paneLaneIdentifiers(
            entries.flatMap((e) => e.kind === "agent" ? [e.agent.sessionId ?? e.nodeKey] : []),
            this.#laneIdentifiers,
          ).get(ag.sessionId ?? targetAgentKey)
        : undefined;
      const actorIds = new Set<string>([targetAgentKey]);
      if (ag?.sessionId) actorIds.add(ag.sessionId);
      if (ag?.convId) actorIds.add(ag.convId);
      for (const ch of ag?.delegatedChildren ?? []) {
        actorIds.add(ch.id);
        if (ch.sessionId) actorIds.add(ch.sessionId);
      }
      const wsProjectsInScope = new Set<string>();
      if (ag?.project) wsProjectsInScope.add(ag.project);
      return {
        info: {
          kind: "agent",
          label: laneId ?? ag?.label ?? targetAgentKey,
          groupKey,
          wsIndex: selected.wsIndex,
          ...(ag?.workspace !== undefined ? { workspace: ag.workspace } : {}),
          ...(ag?.sessionId !== undefined ? { sessionId: ag.sessionId } : {}),
          id: targetAgentKey,
        },
        delegationNote: ag?.delegatedDegraded
          ? ag.delegatedDegradedReason ?? "provenance indéterminée"
          : undefined,
        decisionScope: repoScope,
        projectsInPortfolio,
        workspaceNamesInPortfolio,
        workspaceProjectsInScope: wsProjectsInScope,
        sessionIds: actorIds,
        agentIds: actorIds,
        actorIds,
        ownerMap,
        portfolioWorkspaceOwners,
      };
    }

    if (selected.kind === "subagent") {
      const actorIds = new Set<string>([selected.child.id]);
      if (selected.child.sessionId) actorIds.add(selected.child.sessionId);
      return {
        info: {
          kind: "subagent",
          label: selected.child.label,
          groupKey,
          wsIndex: selected.wsIndex,
          ...(selected.workspaceName !== undefined ? { workspace: selected.workspaceName } : {}),
          ...(selected.child.sessionId !== undefined
            ? { sessionId: selected.child.sessionId }
            : {}),
          id: selected.child.id,
        },
        projectsInPortfolio,
        workspaceNamesInPortfolio,
        workspaceProjectsInScope: new Set<string>(),
        sessionIds: actorIds,
        agentIds: actorIds,
        actorIds,
        ownerMap,
        portfolioWorkspaceOwners,
      };
    }

    return portfolioScope;
  }

  #scopedDecisions(scope: ResolvedScopeContext): RightPanelDecision[] {
    return filterScopedItems(this.#snapshot.decisions, scope.decisionScope ?? scope);
  }

  #initDefaultNodeSelection(): void {
    const entries = this.#treeEntries();
    if (entries.length === 0) return;
    const firstAgent = entries.find((e) => e.kind === "agent");
    const initial = firstAgent ?? entries.find(isTreeEntrySelectable) ?? entries[0];
    if (initial) {
      this.#selectTreeNode(initial.nodeKey);
    }
  }

  #selectTreeNode(nodeKey: string): void {
    const entries = this.#treeEntries();
    const idx = entries.findIndex((e) => e.nodeKey === nodeKey);
    if (idx < 0) return;
    const entry = entries[idx]!;
    if (!isTreeEntrySelectable(entry)) return;
    this.#selectedNodeKey = entry.nodeKey;
    // The selection decides which `whenSelected` rows are listed: leaving an
    // agent hides its rows and shifts every entry below. Index the cursor in
    // the tree as it stands once this node is selected.
    const settled = this.#treeEntries().findIndex((e) => e.nodeKey === nodeKey);
    this.#treeCursor = settled >= 0 ? settled : idx;
    this.activeTabIndex = entry.wsIndex;
    this.#selectedBottomIndex = 0;
    this.#bottomScrollOffset = 0;
    if (entry.kind === "agent") {
      this.#selectedPortfolio = undefined;
      this.#selectedRestorable = undefined;
      this.#selectedExtra = undefined;
      if (entry.agent.sessionIndex !== undefined) {
        this.#selectedSession = entry.agent.sessionIndex;
      }
    } else if (entry.kind === "extra") {
      this.#selectedPortfolio = undefined;
      this.#selectedRestorable = undefined;
      this.#selectedExtra = entry.extra.id;
    } else if (entry.kind === "portfolio") {
      this.#selectedPortfolio = entry.wsIndex;
      this.#selectedRestorable = undefined;
      this.#selectedExtra = undefined;
    } else if (entry.kind === "restorable-expander") {
      this.#selectedPortfolio = undefined;
      this.#selectedRestorable = -1;
      this.#selectedExtra = undefined;
    } else if (entry.kind === "restorable") {
      this.#selectedPortfolio = undefined;
      this.#selectedRestorable = entry.rowIndex;
      this.#selectedExtra = undefined;
    } else {
      this.#selectedPortfolio = undefined;
      this.#selectedRestorable = undefined;
      this.#selectedExtra = undefined;
    }
  }

  #focusPortfolioNode(groupKey: string): void {
    const entries = this.#treeEntries();
    const idx = entries.findIndex(
      (e) => e.kind === "portfolio" && e.groupKey === groupKey,
    );
    if (idx >= 0) {
      this.#selectTreeNode(entries[idx]!.nodeKey);
      this.#ensureSelectedRowVisible();
    }
  }

  #clampSelection(): void {
    const entries = this.#treeEntries();
    if (entries.length === 0) {
      this.#treeCursor = 0;
      this.#selectedNodeKey = undefined;
      this.#selectedSession = 0;
      this.#selectedRestorable = undefined;
      this.#selectedPortfolio = undefined;
      this.#selectedExtra = undefined;
      this.#selectedBottomIndex = 0;
      return;
    }

    let nextIdx = -1;
    let movedToFold = false;
    if (this.#selectedNodeKey !== undefined) {
      nextIdx = entries.findIndex((e) => e.nodeKey === this.#selectedNodeKey && isTreeEntrySelectable(e));
      if (nextIdx < 0) {
        const selectedNodeKey = this.#selectedNodeKey;
        nextIdx = entries.findIndex((e) => e.kind === "stopped-fold" && e.hiddenNodeKeys.includes(selectedNodeKey));
        movedToFold = nextIdx >= 0;
      }
    }
    if (nextIdx < 0) {
      // Preserve parent portfolio / nearest selectable row if a leaf closed or vanished.
      const prevIdx = Math.max(0, Math.min(entries.length - 1, this.#treeCursor));
      if (isTreeEntrySelectable(entries[prevIdx]!)) {
        nextIdx = prevIdx;
      } else {
        nextIdx = entries.findIndex(isTreeEntrySelectable);
        if (nextIdx < 0) nextIdx = 0;
      }
    }
    this.#treeCursor = nextIdx;
    this.#selectedNodeKey = entries[nextIdx]!.nodeKey;
    const cur = entries[nextIdx]!;
    this.activeTabIndex = cur.wsIndex;

    const sLen = this.#visibleActiveSessions().length;
    this.#selectedSession = sLen === 0 ? 0 : Math.min(this.#selectedSession, sLen - 1);
    const scopeCtx = this.#resolveSelectedScope();
    const bottomCount = scopeCtx
      ? this.#bottomView === "decisions"
        ? this.#scopedDecisions(scopeCtx).length
        : this.#trackList(scopeCtx).items.length
      : 0;
    this.#selectedBottomIndex =
      bottomCount === 0 ? 0 : Math.min(this.#selectedBottomIndex, bottomCount - 1);
    this.#selectedDecision = this.#selectedBottomIndex;
    if (movedToFold) this.#ensureTreeSelectionVisible();
  }

  childCols(totalCols: number): number {
    return this.geometry(totalCols, this.#stdout.rows).childCols;
  }

  reservedCols(): number {
    return this.geometry(this.#stdout.columns ?? 0, this.#stdout.rows).reservedCols;
  }

  toggle(): void {
    this.#slashPrompt = undefined;
    this.#notice = undefined;
    if (!this.#open) {
      const totalCols = this.#stdout.columns ?? 0;
      if (totalCols > 0 && totalCols - this.#width < RIGHT_PANEL_MIN_CHILD_COLS) {
        // Opening refused below minimum child columns; keep marker strip intact.
        this.#open = false;
        this.#focus = false;
        this.#barSelectionActive = false;
        this.paint();
        this.#onSelectionChange?.();
        return;
      }
      this.#open = true;
      this.#focus = true;
      this.#barSelectionActive = true;
      this.#onOpen?.();
      this.start(); /* `close()` released the sweep: one toggle must not kill it. */
    } else {
      this.close();
    }
    this.paint();
    this.#onSelectionChange?.();
  }

  /** Collapse the pane and release its sweep. */
  close(): void {
    this.#open = false;
    this.#focus = false;
    this.#barSelectionActive = false;
    this.stop();
    if (this.#overlay?.detach) this.setOverlay(undefined);
  }

  onResize(): void {
    const totalCols = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows;
    // Preserve focus state across temporary short-height shrink (< 10 rows)
    // so resizing back restores original focus rules (ARCH.md §3 L4); drop
    // focus only when width itself becomes too narrow for the panel.
    const tooShort = totalRows !== undefined && totalRows < RIGHT_PANEL_MIN_ROWS;
    if (
      this.#open &&
      !tooShort &&
      totalCols > 0 &&
      totalCols - this.#width < RIGHT_PANEL_MIN_CHILD_COLS
    ) {
      this.#focus = false;
      this.#barSelectionActive = false;
    }
    this.paint();
    this.#onSelectionChange?.();
  }

  dispose(): void {
    this.stop();
    this.#overlay?.detach?.();
    this.#open = false;
    this.#focus = false;
    this.#barSelectionActive = false;
    this.#lastPaintedGeometry = undefined;
    this.#parser.reset();
  }

  paint(): void {
    this.#paintFrame(false);
  }

  #paintFrame(onlyIfChanged: boolean): void {
    const totalCols = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows ?? 0;
    const geom = this.geometry(totalCols, this.#stdout.rows);
    const prev = this.#lastPaintedGeometry;
    if (!this.isPaintActive()) {
      if (prev && prev.reservedCols > 0 && totalCols > 0 && totalRows > 0) {
        const freed = freedPanelColumnSpan(prev, geom);
        if (freed) {
          const blank = " ".repeat(freed.width);
          const clearRows = Math.min(prev.panelRows, totalRows);
          let clearOut = "\x1b[?6l\x1b[4l\x1b[0m";
          for (let row = 1; row <= clearRows; row += 1) {
            clearOut += `\x1b[${row};${freed.startCol}H${blank}`;
          }
          clearOut += this.#restoreChildState?.() ?? "";
          this.#stdout.write(clearOut);
        }
      }
      this.#lastPaintedGeometry = undefined;
      this.#lastPaintedFrame = undefined;
      return;
    }
    const width = geom.reservedCols;
    if (width <= 0) return;
    const panelRows = geom.panelRows;
    const columns = panelColumns(geom);
    const lines = this.#renderLines(columns.contentStart, columns.contentWidth, panelRows);
    const blank = " ".repeat(columns.contentWidth);
    // Never use DECSC/SCOSC (ESC 7/8, CSI s/u) or ?69/DECSLRM (PANEL:182-183).
    // Reset origin/insert/SGR before painting, then restore from the child-sized headless model.
    let out = "\x1b[?6l\x1b[4l\x1b[0m";
    if (prev) {
      const freed = freedPanelColumnSpan(prev, geom);
      if (freed) {
        const freedBlank = " ".repeat(freed.width);
        const clearRows = Math.min(Math.max(prev.panelRows, panelRows), totalRows);
        for (let row = 1; row <= clearRows; row += 1) {
          out += `\x1b[${row};${freed.startCol}H${freedBlank}`;
        }
      }
    }
    const separatorCol = columns.separatorCol;
    if (separatorCol !== undefined) {
      // Inc5-4 (B): the vertical separator first, at its absolute column, on
      // every panel row: a clear border between the panel and the session.
      for (let row = 1; row <= panelRows; row += 1) {
        out += `\x1b[${row};${separatorCol}H${this.#separatorGlyph(row)}\x1b[0m`;
      }
    }
    for (let row = 1; row <= panelRows; row += 1) {
      out += `\x1b[${row};${columns.contentStart}H`;
      // Each content row is erased to its width first (ECH keeps the cursor),
      // then written fitted to that width: stale panel text never survives
      // and a row never reaches the separator nor the session.
      if (separatorCol !== undefined) out += `\x1b[${columns.contentWidth}X`;
      out += `${lines[row - 1] ?? blank}\x1b[0m`;
    }
    if (onlyIfChanged && prev !== undefined && out === this.#lastPaintedFrame) return;
    this.#lastPaintedFrame = out;
    out += this.#restoreChildState?.() ?? "";
    this.#lastPaintedGeometry = geom;
    this.#stdout.write(out);
  }

  /**
   * Vertical separator between the panel and the session: a light rule, with
   * a junction on the tree/bottom separator row, bold while it is dragged.
   */
  #separatorGlyph(row: number): string {
    const left = this.#side === "left";
    const joint = row === this.#dividerRow;
    if (this.#widthDrag) return this.#styleSgr(joint ? (left ? "┫" : "┣") : "┃", "\x1b[1m");
    return this.#styleSgr(joint ? (left ? "┤" : "├") : "│", "\x1b[90m");
  }

  /** Outer column of the vertical separator, when the panel is open. */
  separatorCol(): number | undefined {
    return panelColumns(this.geometry()).separatorCol;
  }

  #buildHeaderLine(width: number, scrollMarker?: string): string {
    if (this.#slashPrompt !== undefined) {
      return truncate(`${this.#slashPrompt}_`, width);
    }
    if (this.#notice !== undefined) {
      return truncate(this.#notice, width);
    }
    if (this.#portfolioWriteError !== undefined) {
      return this.#styleSgr(truncate(this.#portfolioWriteError, width), "\x1b[31m");
    }
    const baseHeader = this.#labels.portfoliosHeader ?? "Portefeuilles";
    const formattedHeader =
      baseHeader === "portefeuilles" || baseHeader === "portfolios"
        ? "Portefeuilles"
        : baseHeader;
    if (scrollMarker !== undefined && width >= 8) {
      return `${truncateFit(formattedHeader, width - 2, true)}${this.#styleSgr(scrollMarker, "\x1b[2m")}`;
    }
    return truncate(formattedHeader, width);
  }

  /**
   * Separator between the tree and the bottom zone: a dim rule with a small
   * grip in the middle (drag it to resize the bottom zone) and a ▼ near its
   * right end while tree rows remain below the viewport.
   */
  #buildDividerLine(width: number, treeBelow: boolean): string {
    const chars = Array.from("─".repeat(width));
    if (width >= 12) {
      const mid = Math.floor((width - 3) / 2);
      for (let i = 0; i < 3; i += 1) chars[mid + i] = "═";
    }
    if (treeBelow && width >= 4) chars[width - 2] = "▼";
    const text = chars.join("");
    return this.#bottomDrag ? this.#styleSgr(text, "\x1b[1m") : this.#styleSgr(text, "\x1b[2m");
  }

  #buildModeBarAndSpans(
    panelStartCol: number,
    width: number,
    scope: ResolvedScopeContext | undefined,
    compactResize: boolean,
    scrollMarker?: string,
  ): {
    modeLine: string;
    spans: ViewHitSpan[];
    resizeSpans: ResizeHitSpan[];
  } {
    const decTok = this.#bottomView === "decisions" ? "[Décisions]" : "Décisions";
    const trkTok = this.#bottomView === "track" ? "[Suivi]" : "Suivi";
    const spans: ViewHitSpan[] = [];
    const decCols = panelDisplayColumns(decTok);
    const trkCols = panelDisplayColumns(trkTok);
    const sep = width <= 34 ? " " : "  ";
    const sepCols = sep.length;
    if (decCols > 0) {
      spans.push({
        view: "decisions",
        startCol: panelStartCol,
        endCol: panelStartCol + Math.min(width, decCols) - 1,
      });
    }
    const trkOffset = decCols + sepCols;
    if (trkOffset < width && trkCols > 0) {
      spans.push({
        view: "track",
        startCol: panelStartCol + trkOffset,
        endCol: panelStartCol + Math.min(width, trkOffset + trkCols) - 1,
      });
    }
    const modePrefix = `${decTok}${sep}${trkTok}`;
    const scopeSuffix = scope ? ` · ${scope.info.label}` : "";
    const leftText = `${modePrefix}${scopeSuffix}`;
    const resizeSpans: ResizeHitSpan[] = [];
    const buttons = "[-] [+]";
    // Discreet ▲/▼ markers of the bottom zone, right-aligned (2 columns).
    const marker =
      scrollMarker !== undefined && width >= panelDisplayColumns(modePrefix) + 3
        ? scrollMarker
        : undefined;
    const markerCols = marker !== undefined ? 2 : 0;
    const styledMarker = marker !== undefined ? this.#styleSgr(marker, "\x1b[2m") : "";
    if (
      compactResize &&
      this.#resizable &&
      width >= panelDisplayColumns(modePrefix) + 2 + buttons.length + markerCols
    ) {
      const availForLeft = width - buttons.length - 1 - markerCols;
      const fittedLeft = truncateFit(leftText, availForLeft, false);
      const pad = Math.max(1, width - panelDisplayColumns(fittedLeft) - buttons.length - markerCols);
      const btnCol = panelStartCol + panelDisplayColumns(fittedLeft) + pad;
      resizeSpans.push(
        { delta: -RIGHT_PANEL_WIDTH_STEP, startCol: btnCol, endCol: btnCol + 2 },
        { delta: RIGHT_PANEL_WIDTH_STEP, startCol: btnCol + 4, endCol: btnCol + 6 },
      );
      return {
        modeLine: `${truncate(`${fittedLeft}${" ".repeat(pad)}${buttons}`, width - markerCols)}${styledMarker}`,
        spans,
        resizeSpans,
      };
    }
    if (marker !== undefined) {
      return {
        modeLine: `${truncate(leftText, width - markerCols)}${styledMarker}`,
        spans,
        resizeSpans,
      };
    }
    return { modeLine: truncate(leftText, width), spans, resizeSpans };
  }

  #buildResizeFooterSpans(panelStartCol: number, width: number, hintText?: string): {
    footerLine: string;
    resizeSpans: ResizeHitSpan[];
  } {
    const resizeSpans: ResizeHitSpan[] = [];
    const buttons = "[-] [+]";
    if (this.#resizable && width >= buttons.length + 2) {
      const maxLeft = width - buttons.length - 1;
      const leftRaw = hintText ? truncateFit(hintText, maxLeft, false) : "";
      const leftStyled = leftRaw ? this.#styleSgr(leftRaw, "\x1b[2m") : "";
      const free = width - panelDisplayColumns(leftRaw) - buttons.length;
      const widthLabel = free >= 9 ? "largeur " : "";
      const pad = free - widthLabel.length;
      const firstCol = panelStartCol + panelDisplayColumns(leftRaw) + pad + widthLabel.length;
      resizeSpans.push(
        { delta: -RIGHT_PANEL_WIDTH_STEP, startCol: firstCol, endCol: firstCol + 2 },
        { delta: RIGHT_PANEL_WIDTH_STEP, startCol: firstCol + 4, endCol: firstCol + 6 },
      );
      return {
        footerLine: `${leftStyled}${" ".repeat(pad)}${this.#styleSgr(widthLabel, "\x1b[2m")}${buttons}`,
        resizeSpans,
      };
    }
    return {
      footerLine: hintText ? this.#styleSgr(truncate(hintText, width), "\x1b[2m") : " ".repeat(width),
      resizeSpans,
    };
  }

  #hintLines(width: number, panelRows: number): string[] {
    const hints = this.#labels.hints ?? [];
    if (hints.length === 0 || panelRows < 16 || width <= 0) return [];
    const first = hints[0];
    if (!first) return [];
    // The first hint that fits next to the width buttons wins (most useful
    // first, shorter variants after); otherwise the first one, cut.
    const room = this.#resizable ? width - "[-] [+]".length - 1 : width;
    const fitting = hints.find((hint) => panelDisplayColumns(hint) <= room);
    return [truncateFit(fitting ?? first, width, false)];
  }

  /** The counter row only lists or hides its parent's closed children: no action leaves the panel. */
  #toggleChildFold(parentSessionId: string): { dirty: boolean; selectionChanged: boolean; actions: RightPanelAction[] } {
    if (!this.#openChildFolds.delete(parentSessionId)) this.#openChildFolds.add(parentSessionId);
    this.#clampSelection();
    this.#ensureSelectedRowVisible();
    return { dirty: true, selectionChanged: true, actions: [] };
  }

  #childState(child: RightPanelDelegatedChild): TreeState {
    const ids = new Set<string>([child.id]);
    if (child.sessionId) ids.add(child.sessionId);
    const level = strongestLevelForActors(this.#snapshot.decisions, ids);
    return sessionTreeState(subagentStatusFromState(child.externalState ? webjobMappedState(child.externalState) : child.state), level);
  }

  #agentState(agent: UnifiedAgentNode, inheritChildren: boolean): TreeState {
    const ids = new Set<string>([agent.agentKey]);
    if (agent.sessionId) ids.add(agent.sessionId);
    if (agent.convId) ids.add(agent.convId);
    const level = strongestLevelForActors(this.#snapshot.decisions, ids);
    const status = agent.tags.includes("arrêt manuel") ? "paused" : agent.status;
    let state = sessionTreeState(status, level);
    if (inheritChildren) {
      for (const child of agent.delegatedChildren) {
        state = mostSevereState(state, this.#childState(child));
      }
    }
    return state;
  }

  #foldedBranchState(
    agents: readonly UnifiedAgentNode[],
    scope: ResolvedScopeContext | undefined,
  ): TreeState | undefined {
    let state: TreeState | undefined;
    for (const agent of agents) {
      state = mostSevereState(state, this.#agentState(agent, true));
    }
    for (const decision of scope ? this.#scopedDecisions(scope) : []) {
      // An unassigned repository blocker applies to the whole branch.
      const repoBlocked = (decision.project || decision.workspace) &&
        !decision.sessionId && !decision.agentId && !decision.actorIds?.length &&
        decision.outcome !== "deferred" && resolveDecisionBlockingState(decision) === "blocking";
      state = mostSevereState(state, repoBlocked ? "red" : resolveDecisionLevel(decision));
    }
    return state;
  }

  #foldedPortfolioState(
    ws: RightPanelWorkspace,
    children: ReadonlyMap<RightPanelWorkspace, readonly RightPanelWorkspace[]>,
  ): TreeState | undefined {
    const ownership = this.#ownershipIndexes();
    let state: TreeState | undefined;
    const pending = [ws];
    while (pending.length > 0) {
      const group = pending.pop()!;
      const agents = this.#collectAgentsForWorkspace(group);
      const scope = this.#portfolioScope(group, this.#snapshot.workspaces.indexOf(group), agents, ownership);
      const groupState = this.#foldedBranchState(agents, scope);
      if (groupState !== undefined) state = mostSevereState(state, groupState);
      pending.push(...(children.get(group) ?? []));
    }
    return state;
  }

  #stateSign(state: TreeState | undefined): ReturnType<typeof stateSign> | undefined {
    return state === undefined ? undefined : stateSign(state, this.#glyphStyle, this.#glyphWidthOracle);
  }

  #cliMark(tool: string | undefined): string | undefined {
    if (!this.#glyphStyle.emoji || !tool || !Object.hasOwn(CLI_MARKS, tool)) return undefined;
    const glyph = CLI_MARKS[tool]!;
    if (!this.#glyphWidthOracle) return glyph;
    const width = checkedGlyphWidth(glyph, this.#glyphWidthOracle);
    return width >= 1 && width <= rowMarkColumns(glyph) ? glyph : undefined;
  }

  #buildTreeRows(width: number, panelStartCol: number): RenderedListRow[] {
    const hierarchy = this.#portfolioHierarchy();
    const entries = this.#treeEntries(hierarchy);
    if (entries.length === 0) {
      return [{ text: truncate("(aucun portefeuille)", width) }];
    }
    const narrow = width <= 34;
    const agents = entries.filter((entry) => entry.kind === "agent");
    const identifiers = paneLaneIdentifiers(agents.map((entry) => entry.agent.sessionId ?? entry.nodeKey), this.#laneIdentifiers);
    const reserved = new Set(identifiers.values());
    // A lane the snapshot could only name by the raw-hash fallback is drawn under the
    // identifier allocated for it: that hash names whichever lane hashed into it first,
    // so it would go on naming THIS lane by the identity of one that has since gone.
    const titleOf = ({ agent, repo, nodeKey }: (typeof agents)[number]) => {
      const name = fallbackLabel(agent)
        ? identifiers.get(agent.sessionId ?? nodeKey) ?? agent.label
        : agent.label;
      return repo && name !== repo.name ? `${repo.name} · ${name}` : name;
    };
    const labelCounts = new Map<string, number>();
    for (const title of agents.map(titleOf)) labelCounts.set(title, (labelCounts.get(title) ?? 0) + 1);
    const rows: RenderedListRow[] = [];
    let groupIndent = "";
    const displayed = this.#snapshot.displayedSessionId ?? this.#snapshot.workspaces
      .flatMap((ws) => [...ws.sessions, ...(ws.pinned ?? [])])
      .filter((session) => session.displayedHere)
      .map((session) => "id" in session ? session.id : session.sessionId)
      .find((id) => id !== undefined);

    entries.forEach((entry, entryIdx) => {
      const isSelected = this.#focusZone === "tree" && entryIdx === this.#treeCursor;
      const sessionId = entry.kind === "agent" ? entry.agent.sessionId
        : entry.kind === "subagent" ? entry.child.sessionId : undefined;
      const isDisplayed = displayed !== undefined && sessionId === displayed;
      const rowSgr = isDisplayed ? "\x1b[7m" : isSelected ? (displayed ? "\x1b[4m" : "\x1b[7m") : "";

      if (entry.kind === "portfolio") {
        groupIndent = " ".repeat(Math.min(entry.depth * (narrow ? 1 : 2), Math.floor(width / 4)));
        if (entry.unsupportedSchemaVersion !== undefined) {
          const body = truncate(
            `${groupIndent}! ${entry.displayTitle} (version de schéma ${entry.unsupportedSchemaVersion} non prise en charge)`,
            width,
          );
          rows.push({
            text: this.#styleSgr(body, rowSgr || "\x1b[33m"),
            isSelected,
          });
          return;
        }
        if (entry.readOnlyReason !== undefined) {
          const body = truncate(`${groupIndent}! ${entry.displayTitle} (${entry.readOnlyReason})`, width);
          rows.push({
            text: this.#styleSgr(body, rowSgr || "\x1b[33m"),
            isSelected,
          });
          return;
        }
        const ws = this.#snapshot.workspaces[entry.wsIndex]!;
        const arrow = entry.expanded ? "▾" : "▸";
        const loadingTag = ws.loaded === false || ws.hydrationState === "loading" ? " …" : "";
        const state = entry.expanded ? undefined
          : this.#foldedPortfolioState(ws, hierarchy.children);
        const { text } = formatStatusRow({
          panelStartCol, width, indent: groupIndent, foldSymbol: arrow,
          title: entry.displayTitle + loadingTag, tags: [], rowSgr,
          sign: this.#stateSign(state), glyphStyle: this.#glyphStyle,
        });
        rows.push({
          text,
          ...(entry.isPersistent || entry.groupKey === "view:inactifs"
            ? {
                hit: {
                  type: "toggle-portfolio" as const,
                  tab: entry.title,
                  ...(entry.explicitGroupKey !== undefined
                    ? { groupKey: entry.explicitGroupKey }
                    : {}),
                  open: !entry.expanded,
                },
              }
            : {
                hit: {
                  type: "select-tab" as const,
                  index: entry.wsIndex,
                },
              }),
          isSelected,
        });
        return;
      }

      if (entry.kind === "portfolio-note") {
        const body = truncate(groupIndent + entry.text, width);
        rows.push({
          text: entry.tone === "warn" ? this.#styleSgr(body, "\x1b[33m") : this.#styleSgr(body, "\x1b[2m"),
        });
        return;
      }

      if (entry.kind === "workspace") {
        const indent = groupIndent + (narrow ? " " : "  ");
        const { repo } = entry;
        const seat = repo.seat;
        const seatLabel = seat?.conductor === null ? "conducteur inconnu" : "terminal inconnu";
        const title = seat
          ? narrow ? `${seatLabel} · ${repo.name}` : `${repo.name} · ${seatLabel}${seat.conductor ? ` · ${seat.conductor}` : ""}`
          : repo.name;
        const state = repo.expanded ? undefined : this.#foldedBranchState(repo.agents, this.#scopeForEntry(entry, entries));
        const { text } = formatStatusRow({
          panelStartCol, width, indent, foldSymbol: repo.expanded ? "▾" : "▸",
          title, tags: [], rowSgr,
          countSuffix: seat?.stale ? narrow ? " · ancien" : " · dernier état connu" : undefined,
          minTitleCols: seat ? panelDisplayColumns(seatLabel) : undefined,
          sign: this.#stateSign(state), glyphStyle: this.#glyphStyle,
        });
        const foldStart = panelStartCol + indent.length;
        const foldEnd = foldStart + 1;
        rows.push({
          text,
          hit: {
            type: "select-workspace",
            groupKey: entry.groupKey,
            workspace: entry.workspaceName,
          },
          foldHit: {
            type: "toggle-workspace",
            groupKey: entry.groupKey,
            workspace: entry.workspaceName,
            expanded: !repo.expanded,
          },
          foldCols: { startCol: foldStart, endCol: foldEnd },
          isSelected,
        });
        return;
      }

      if (entry.kind === "agent") {
        const ag = entry.agent;
        const repo = entry.repo;
        const compactStop = width <= 36 && ag.delegatedChildren.length === 0 &&
          ag.tags.includes("arrêt manuel");
        const indent = groupIndent + (entry.hasWorkspaceParent && !repo
          ? narrow
            ? "  "
            : "    "
          : narrow
            ? " "
            : "  ");
        const hasChildren = repo ? conductorHasChildren(ag, repo) : ag.delegatedChildren.length > 0;
        const expanded = repo?.expanded ?? entry.delegatedExpanded;
        const foldSymbol = hasChildren ? (expanded ? "▾" : "▸") : undefined;
        const profile = repo ? repoProfileLabel(ag.profile) : undefined;
        const visibleChildren = !repo && hasChildren && !ag.delegatedDegraded
          ? ag.delegatedChildren.filter((child) => child.fold !== true && child.folded !== true).length
          : 0;
        const countSuffix = repo?.seat
          ? repo.seat.stale ? narrow ? " · ancien" : " · dernier état connu" : " · conducteur"
          : profile && ag.label.toLowerCase() !== profile
          ? ` · ${profile}`
          : visibleChildren > 0 ? ` (${visibleChildren})` : "";
        const delegKey = ag.sessionId ?? ag.agentKey;
        const state = repo && !repo.expanded
          ? this.#foldedBranchState(repo.agents, this.#scopeForEntry(entry, entries))
          : this.#agentState(ag, !repo && !entry.delegatedExpanded);
        const title = titleOf(entry);
        const id = identifiers.get(ag.sessionId ?? entry.nodeKey)!;
        // The fallback lane is already drawn under its identifier: naming it twice adds nothing.
        const fallbackNamed = fallbackLabel(ag);
        // An identifier can appear alone or at the end of a disambiguated title.
        const literalId = /(?:^| · )([a-z0-9]{6})$/u.exec(title)?.[1];
        const duplicateTitle = (labelCounts.get(title) ?? 0) > 1 ||
          (literalId !== undefined && literalId !== id && reserved.has(literalId));
        const formatted = formatStatusRow({
          panelStartCol,
          width,
          indent,
          foldSymbol,
          reserveFold: repo !== undefined || !compactStop,
          cliMark: this.#cliMark(ag.session?.tool ?? ag.pin?.tool),
          title,
          titleIdentifier: !fallbackNamed &&
            (duplicateTitle || ag.pin || ag.session?.mission || ag.session?.unmanagedProcess) ? id : undefined,
          duplicateTitle,
          minTitleCols: repo?.seat ? 4 : repo ? panelDisplayColumns(title) : undefined,
          countSuffix,
          tags: ag.tags,
          elsewhere: ag.elsewhere,
          sign: this.#stateSign(state),
          rowSgr,
          glyphStyle: this.#glyphStyle,
        });
        const hit: RightPanelAction = ag.pin && !repo?.seat
          ? {
              type: "activate-pinned-session",
              tab: entry.tab,
              ...(entry.explicitGroupKey !== undefined ? { groupKey: entry.explicitGroupKey } : {}),
              convId: ag.pin.convId,
              label: ag.pin.label,
              ...(ag.pin.sessionId !== undefined ? { sessionId: ag.pin.sessionId } : {}),
            }
          : {
              type: "select-session",
              index: ag.sessionIndex ?? 0,
              sessionId: ag.sessionId ?? ag.agentKey,
            };
        rows.push({
          text: formatted.text,
          hit,
          ...(hasChildren
            ? {
                foldHit: repo ? {
                  type: "toggle-workspace" as const,
                  groupKey: entry.groupKey,
                  workspace: repo.name,
                  expanded: !expanded,
                } : {
                  type: "toggle-delegated-expander" as const,
                  sessionId: delegKey,
                  expanded: !expanded,
                },
                foldCols: {
                  startCol: panelStartCol + formatted.foldEndRelCol - 1,
                  endCol: panelStartCol + formatted.foldEndRelCol - (repo ? 1 : 0),
                },
              }
            : {}),
          isSelected,
        });
        return;
      }

      if (entry.kind === "stopped-fold") {
        const prefix = groupIndent + (narrow ? "    " : "      ");
        rows.push({
          text: this.#styleSgr(truncate(`${prefix}${entry.text}`, width), rowSgr),
          hit: { type: "toggle-stopped-fold", nodeKey: entry.nodeKey },
          isSelected,
        });
        return;
      }

      if (entry.kind === "extra") {
        const prefix = groupIndent + (entry.hasWorkspaceParent ? (narrow ? "    " : "      ") : "    ");
        const body = truncate(`${prefix}${entry.extra.text}`, width);
        rows.push({
          text: this.#styleSgr(body, rowSgr),
          ...(entry.extra.activatable === true
            ? {
                hit: {
                  type: "activate-extra-row" as const,
                  sessionId: entry.sessionId,
                  rowId: entry.extra.id,
                },
              }
            : {}),
          isSelected,
        });
        return;
      }

      if (entry.kind === "subagent") {
        const ch = entry.child;
        const indent = groupIndent + (entry.hasWorkspaceParent
          ? narrow
            ? "    "
            : "      "
          : narrow
            ? "   "
            : "    ");
        if (ch.fold === true) {
          const label = this.#openChildFolds.has(entry.parentSessionId) ? ch.label.replace("▸", "▾") : ch.label;
          rows.push({
            text: this.#styleSgr(truncate(`${indent}${label}`, width), rowSgr),
            hit: { type: "activate-delegated-child", parentSessionId: entry.parentSessionId, childId: ch.id },
            isSelected,
          });
          return;
        }
        if (isWebjobOrigin(ch.origin)) {
          /* Non-interactive row: budget is width minus indent, gap and sign reserve; no hit. */
          const formatted = formatStatusRow({
            panelStartCol, width, indent,
            title: formatSubcontractedRow(ch, Math.max(0, width - indent.length - 4)),
            tags: [], sign: this.#stateSign(this.#childState(ch)), rowSgr, glyphStyle: this.#glyphStyle,
          });
          rows.push({ text: formatted.text, isSelected });
          return;
        }
        const childTags = ch.state === "unavailable" ? ["indisponible"]
          : ch.activationSuspended ? ["suspendu"] : [];
        const formatted = formatStatusRow({
          panelStartCol,
          width,
          indent,
          cliMark: this.#cliMark(ch.tool),
          title: ch.label,
          tags: childTags,
          sign: this.#stateSign(this.#childState(ch)),
          rowSgr,
          glyphStyle: this.#glyphStyle,
        });
        rows.push({
          text: formatted.text,
          hit: {
            type: "activate-delegated-child",
            parentSessionId: entry.parentSessionId,
            childId: ch.id,
            ...(ch.sessionId !== undefined ? { sessionId: ch.sessionId } : {}),
          },
          isSelected,
        });
        return;
      }

      if (entry.kind === "restorable-expander") {
        const arrow = entry.expanded ? "▾" : "▸";
        const body = truncate(`${groupIndent}  ${arrow} ${entry.header}`, width);
        rows.push({
          text: this.#styleSgr(body, rowSgr),
          hit: {
            type: "toggle-restorable-expander",
            tab: entry.tab,
            groupKey: entry.groupKey,
            expanded: !entry.expanded,
          },
          isSelected,
        });
        return;
      }

      if (entry.kind === "restorable-archive") {
        const arrow = entry.expanded ? "▾" : "▸";
        const body = truncate(`${groupIndent}    ${arrow} ${entry.header}`, width);
        rows.push({
          text: this.#styleSgr(body, rowSgr),
          hit: {
            type: "toggle-restorable-archive",
            tab: entry.tab,
            groupKey: entry.groupKey,
            expanded: !entry.expanded,
          },
          isSelected,
        });
        return;
      }

      // restorable row
      const row = entry.row;
      const body = truncate(restorableRowLine(groupIndent + entry.indent, row, width), width);
      rows.push({
        text: this.#styleSgr(body, rowSgr),
        ...(row.relaunch !== undefined &&
        row.cached !== true &&
        row.reason !== "stopped-by-owner"
          ? { hit: { type: "activate-restorable-row" as const, key: row.key } }
          : {}),
        isSelected,
      });
    });

    for (const line of this.#webLaneLines()) rows.push({ text: truncate(line, width) });
    for (const footer of this.#snapshot.footerRows ?? []) {
      rows.push({ text: truncate(footer, width) });
    }
    return rows;
  }

  #buildBottomRows(
    panelStartCol: number,
    width: number,
    scope: ResolvedScopeContext | undefined,
  ): RenderedListRow[] {
    if (!scope) {
      return [
        {
          text: this.#styleSgr(
            truncate(
              this.#bottomView === "decisions" ? "Aucune décision" : "Aucun élément de suivi",
              width,
            ),
            "\x1b[2m",
          ),
        },
      ];
    }

    const rows: RenderedListRow[] = [];
    if (this.#bottomView === "decisions") {
      const scoped = this.#scopedDecisions(scope);
      const scopedDegraded = filterScopedDegraded(this.#snapshot.decisionsDegraded ?? [], scope.decisionScope ?? scope);
      if (scoped.length === 0) {
        if (scopedDegraded.length > 0) {
          for (const deg of scopedDegraded) {
            rows.push({
              text: this.#styleSgr(truncate(`✖ Indisponible (${deg.project})`, width), "\x1b[33m"),
            });
          }
          return rows;
        }
        return [
          {
            text: this.#styleSgr(truncate("Aucune décision", width), "\x1b[2m"),
          },
        ];
      }

      scoped.forEach((d, idx) => {
        const isSelected = this.#focusZone === "bottom" && idx === this.#selectedBottomIndex;
        const level = resolveDecisionLevel(d);
        const { text } = formatStatusRow({
          panelStartCol,
          width,
          indent: "",
          title: `${DECISION_LEVEL_LABEL[level]} · ${d.title}`,
          tags: [],
          sign: this.#stateSign(level),
          rowSgr: isSelected ? "\x1b[7m" : "",
          glyphStyle: this.#glyphStyle,
        });
        rows.push({
          text,
          hit: { type: "select-decision", index: idx, decisionId: d.id },
          isSelected,
        });
        if (d.dossierLink) {
          const linkText =
            d.dossierLinkClass === "not-openable"
              ? `  ${d.dossierLink} (non ouvrable)`
              : `  ${d.dossierLink}`;
          rows.push({
            text: this.#styleSgr(truncate(linkText, width), "\x1b[2m"),
            hit: { type: "open-link", target: d.dossierLink },
          });
        }
      });
      for (const deg of scopedDegraded) {
        rows.push({
          text: this.#styleSgr(truncate(`✖ Indisponible (${deg.project})`, width), "\x1b[33m"),
        });
      }
      return rows;
    }

    // Suivi: what is to do and in progress first; done and cancelled items
    // only behind the filter row at the end of the list (inc5-4 C).
    const { items: scopedItems, closedCount, openCount } = this.#trackList(scope);
    const scopedTrackDegraded = filterScopedDegraded(
      this.#snapshot.trackDegraded ?? this.#snapshot.decisionsDegraded ?? [],
      scope,
    );
    if (scopedItems.length === 0 && closedCount === 0) {
      if (scopedTrackDegraded.length > 0) {
        for (const deg of scopedTrackDegraded) {
          rows.push({
            text: this.#styleSgr(truncate(`✖ Indisponible (${deg.project})`, width), "\x1b[33m"),
          });
        }
        return rows;
      }
      return [
        {
          text: this.#styleSgr(truncate("Aucun élément de suivi", width), "\x1b[2m"),
        },
      ];
    }
    if (openCount === 0) {
      rows.push({ text: this.#styleSgr(truncate("Rien à faire ni en cours", width), "\x1b[2m") });
    }

    scopedItems.forEach((item, idx) => {
      const isSelected = idx === this.#selectedBottomIndex;
      const st = (item.realization ?? item.status).toLowerCase();
      let glyph = "○";
      let ansi = "\x1b[37m";
      if (st === "done" || st === "accepted" || st === "pass") {
        glyph = "✓";
        ansi = "\x1b[32m";
      } else if (st === "blocked") {
        glyph = "✖";
        ansi = "\x1b[31m";
      } else if (st === "in-progress" || st === "working" || st === "active") {
        glyph = "◐";
        ansi = "\x1b[32m";
      }
      const badgeCode = item.stage ?? item.status;
      const badge = Object.hasOwn(trackBadgesFr, badgeCode) ? trackBadgesFr[badgeCode] : badgeCode;
      const wsSuffix =
        scope.info.kind === "portfolio" && item.workspace
          ? ` (${formatWorkspaceRepoName(item.workspace)})`
          : "";
      // The status sign and the badge sit at absolute columns, so the badge
      // never drifts with the advance the terminal reports for the sign.
      const fitted = paintFromColumns(
        panelStartCol,
        width,
        [
          { text: this.#styleSgr(glyph, ansi), col: panelStartCol },
          {
            text: this.#styleSgr(`[${badge}]`, idx >= openCount ? "\x1b[2m" : ansi),
            col: panelStartCol + SIGN_MARK_COLUMNS + 1,
          },
        ],
        ` ${item.title}${wsSuffix}`,
        SIGN_MARK_COLUMNS,
      );
      if (idx === openCount && closedCount > 0) rows.push(this.#closedTrackRow(width, closedCount));
      rows.push({
        text: isSelected && !this.#monochrome
          ? `\x1b[7m${fitted}\x1b[0m`
          : this.#styleSgr(fitted, idx >= openCount ? "\x1b[2m" : ansi),
        hit: { type: "select-track-item", index: idx },
        isSelected,
      });
    });
    if (closedCount > 0 && !this.#showClosedTrack) rows.push(this.#closedTrackRow(width, closedCount));
    for (const deg of scopedTrackDegraded) {
      rows.push({
        text: this.#styleSgr(truncate(`✖ Indisponible (${deg.project})`, width), "\x1b[33m"),
      });
    }
    return rows;
  }

  /** Suivi items of a scope: open ones, then the closed ones when shown. */
  #trackList(scope: ResolvedScopeContext): {
    items: RightPanelTrackItem[];
    openCount: number;
    closedCount: number;
  } {
    const scoped = filterScopedItems(this.#snapshot.trackItems ?? [], scope);
    const open = scoped.filter((item) => !isClosedTrackItem(item));
    const closed = scoped.filter((item) => isClosedTrackItem(item));
    return {
      items: this.#showClosedTrack ? [...open, ...closed] : open,
      openCount: open.length,
      closedCount: closed.length,
    };
  }

  /** Filter row of the Suivi tab: folds or unfolds the done and cancelled items. */
  #closedTrackRow(width: number, count: number): RenderedListRow {
    const noun = count > 1 ? "faits ou annulés" : "fait ou annulé";
    const text = `${this.#showClosedTrack ? "▾" : "▸"} ${count} ${noun} (f)`;
    return {
      text: this.#styleSgr(truncate(text, width), "\x1b[2m"),
      hit: { type: "toggle-track-closed", shown: !this.#showClosedTrack },
    };
  }

  #toggleClosedTrack(): { dirty: boolean; selectionChanged?: boolean; actions: RightPanelAction[] } {
    this.#showClosedTrack = !this.#showClosedTrack;
    const scope = this.#resolveSelectedScope();
    const count = scope ? this.#trackList(scope).items.length : 0;
    this.#selectedBottomIndex = count === 0 ? 0 : Math.min(this.#selectedBottomIndex, count - 1);
    if (!this.#showClosedTrack) {
      const maxScroll = Math.max(0, this.#lastTotalBottomRows - this.#lastBottomViewportRows);
      this.#bottomScrollOffset = Math.min(this.#bottomScrollOffset, maxScroll);
    }
    return {
      dirty: true,
      selectionChanged: true,
      actions: [{ type: "toggle-track-closed", shown: this.#showClosedTrack }],
    };
  }

  /** True when the Suivi tab lists its done and cancelled items. */
  showsClosedTrack(): boolean {
    return this.#showClosedTrack;
  }

  #getCurrentScrollOffset(): number {
    return this.#focusZone === "bottom" ? this.#bottomScrollOffset : this.#sessionScrollOffset;
  }

  #setCurrentScrollOffset(next: number): void {
    if (this.#focusZone === "bottom") {
      this.#bottomScrollOffset = next;
      this.#decisionScrollOffset = next;
    } else {
      this.#sessionScrollOffset = next;
    }
  }

  #renderLines(panelStartCol: number, width: number, panelRows: number): string[] {
    const lines: string[] = [];
    this.#hitRows.clear();
    this.#foldHitMap.clear();
    this.#tabHitSpans = [];
    this.#viewHitSpans = [];
    this.#resizeHitSpans = [];
    this.#viewFooterRow = undefined;
    this.#modeBarRow = undefined;
    this.#resizeFooterRow = undefined;
    this.#dividerRow = undefined;

    if (!this.isOpen()) {
      const marker = this.#snapshot.degraded
        ? "?"
        : this.#snapshot.collapsedLit
          ? "*"
          : "│";
      const lit = this.#snapshot.collapsedLit && !this.#snapshot.degraded;
      const mid = Math.max(1, Math.floor((panelRows + 1) / 2));
      for (let row = 1; row <= panelRows; row += 1) {
        const ch = row === mid ? marker : "│";
        lines.push(lit && row === mid && !this.#monochrome ? `\x1b[41m${ch}\x1b[0m` : ch);
      }
      return lines;
    }

    lines.push(this.#buildHeaderLine(width));
    if (panelRows <= 1) return lines;

    if (this.#overlay) {
      const hasBottomFooter = panelRows >= 4 && this.#resizable;
      const viewportRows = hasBottomFooter ? panelRows - 2 : panelRows - 1;
      const overlayLines = this.#overlay.render(width, viewportRows);
      for (let i = 0; i < viewportRows; i += 1) {
        lines.push(truncate(overlayLines[i] ?? "", width));
      }
      this.#lastViewportRows = viewportRows;
      this.#lastTotalListRows = viewportRows;
      if (hasBottomFooter) {
        const { footerLine, resizeSpans } = this.#buildResizeFooterSpans(panelStartCol, width);
        this.#resizeHitSpans = resizeSpans;
        this.#resizeFooterRow = panelRows;
        this.#viewFooterRow = panelRows;
        lines.push(footerLine);
      }
      return lines;
    }

    const scope = this.#resolveSelectedScope();
    const treeRows = this.#buildTreeRows(width, panelStartCol);
    const bottomRows = this.#buildBottomRows(panelStartCol, width, scope);

    const { hasFooterRow, hasDivider, bottomHeight, topViewportRows } = this.#layoutRows(panelRows);
    const hintLines = hasFooterRow ? this.#hintLines(width, panelRows) : [];
    const delegationNote = bottomHeight >= 2 ? scope?.delegationNote : undefined;
    const bottomViewportRows = bottomHeight - (delegationNote ? 1 : 0);

    this.#lastPanelRows = panelRows;
    this.#lastFooterRows = hasFooterRow ? 1 : 0;
    this.#lastTopViewportRows = topViewportRows;
    this.#lastBottomViewportRows = bottomViewportRows;
    this.#lastViewportRows = topViewportRows;
    this.#lastTotalListRows = treeRows.length;
    this.#lastTotalBottomRows = bottomRows.length;

    const maxTopScroll = Math.max(0, treeRows.length - topViewportRows);
    const topOffset = Math.max(0, Math.min(maxTopScroll, this.#sessionScrollOffset));
    this.#sessionScrollOffset = topOffset;
    const visibleTop = treeRows.slice(topOffset, topOffset + topViewportRows);
    const treeAbove = topOffset > 0;
    const treeBelow = topOffset + topViewportRows < treeRows.length;
    // Discreet scroll markers: ▲ on the title row, ▼ on the separator.
    if (treeAbove || (treeBelow && !hasDivider)) {
      lines[0] = this.#buildHeaderLine(width, `${treeAbove ? "▲" : " "}${treeBelow && !hasDivider ? "▼" : " "}`);
    }
    const blank = " ".repeat(width);
    for (let i = 0; i < topViewportRows; i += 1) {
      const item = visibleTop[i];
      const rowNum = lines.length + 1;
      if (item) {
        lines.push(item.text);
        if (item.hit) this.#hitRows.set(rowNum, item.hit);
        if (item.foldHit && item.foldCols) {
          this.#foldHitMap.set(rowNum, {
            startCol: item.foldCols.startCol,
            endCol: item.foldCols.endCol,
            action: item.foldHit,
          });
        }
      } else {
        lines.push(blank);
      }
    }

    if (hasDivider) {
      this.#dividerRow = lines.length + 1;
      lines.push(this.#buildDividerLine(width, treeBelow));
    }

    const maxBottomScroll = Math.max(0, bottomRows.length - bottomViewportRows);
    const bottomOffset = Math.max(0, Math.min(maxBottomScroll, this.#bottomScrollOffset));
    const bottomAbove = bottomOffset > 0;
    const bottomBelow = bottomOffset + bottomViewportRows < bottomRows.length;
    const modeBarRow = lines.length + 1;
    this.#modeBarRow = modeBarRow;
    const { modeLine, spans: viewSpans, resizeSpans: compactResize } = this.#buildModeBarAndSpans(
      panelStartCol,
      width,
      scope,
      !hasFooterRow,
      bottomAbove || bottomBelow ? `${bottomAbove ? "▲" : " "}${bottomBelow ? "▼" : " "}` : undefined,
    );
    this.#viewHitSpans = viewSpans;
    this.#viewFooterRow = modeBarRow;
    lines.push(modeLine);
    if (!hasFooterRow && compactResize.length > 0) {
      this.#resizeHitSpans = compactResize;
      this.#resizeFooterRow = modeBarRow;
    }

    this.#bottomScrollOffset = bottomOffset;
    this.#decisionScrollOffset = bottomOffset;
    const visibleBottom = bottomRows.slice(bottomOffset, bottomOffset + bottomViewportRows);
    for (let i = 0; i < bottomViewportRows; i += 1) {
      const item = visibleBottom[i];
      const rowNum = lines.length + 1;
      if (item) {
        lines.push(item.text);
        if (item.hit) this.#hitRows.set(rowNum, item.hit);
      } else {
        lines.push(blank);
      }
    }
    if (delegationNote) {
      lines.push(this.#styleSgr(truncate(delegationNote, width), "\x1b[33m"));
    }

    if (hasFooterRow) {
      const { footerLine, resizeSpans } = this.#buildResizeFooterSpans(
        panelStartCol,
        width,
        hintLines[0],
      );
      const footerRowNum = lines.length + 1;
      lines.push(footerLine);
      if (resizeSpans.length > 0) {
        this.#resizeHitSpans = resizeSpans;
        this.#resizeFooterRow = footerRowNum;
      }
    }

    return lines;
  }

  /**
   * Vertical layout of the open panel: title row, tree viewport, separator,
   * bottom zone (tab bar + rows, 30 % of the panel by default, 20–50 %), and
   * the footer row. The tree keeps every remaining row.
   */
  #layoutRows(panelRows: number): {
    hasFooterRow: boolean;
    hasDivider: boolean;
    bottomHeight: number;
    topViewportRows: number;
  } {
    const hasFooterRow = panelRows >= 15;
    const hasDivider = panelRows >= 11;
    const overheadRows =
      1 + // header "Portefeuilles"
      (hasDivider ? 1 : 0) +
      1 + // mode bar "[Décisions] Suivi · <scope>"
      (hasFooterRow ? 1 : 0);
    const availContent = Math.max(2, panelRows - overheadRows);
    const minBottom = availContent >= 5 ? 2 : 1;
    // The zone counts its tab bar: its rows below the tab bar are one less.
    const zoneRows = bottomZoneRows(panelRows, this.#bottomPercent);
    const bottomHeight = Math.max(1, Math.min(availContent - 1, Math.max(minBottom, zoneRows - 1)));
    const topViewportRows = Math.max(1, availContent - bottomHeight);
    return { hasFooterRow, hasDivider, bottomHeight, topViewportRows };
  }

  /** Keep the selected tree row inside the tree viewport (scroll offset only). */
  #ensureTreeSelectionVisible(): void {
    const geom = this.geometry();
    const width = Math.max(1, panelColumns(geom).contentWidth);
    const treeRows = this.#buildTreeRows(width, geom.panelStartCol || 1);
    const selIdx = treeRows.findIndex((r) => r.isSelected === true);
    if (selIdx < 0) return;
    const vp = Math.max(1, this.#lastTopViewportRows);
    let off = this.#sessionScrollOffset;
    if (selIdx < off) off = selIdx;
    else if (selIdx >= off + vp) off = selIdx - vp + 1;
    this.#sessionScrollOffset = Math.max(0, Math.min(Math.max(0, treeRows.length - vp), off));
  }

  #ensureSelectedRowVisible(): void {
    const geom = this.geometry();
    const { contentStart, contentWidth } = panelColumns(geom);
    const width = Math.max(1, contentWidth);
    if (this.#focusZone === "bottom") {
      const bottomRows = this.#buildBottomRows(contentStart, width, this.#resolveSelectedScope());
      const selIdx = bottomRows.findIndex((r) => r.isSelected === true);
      if (selIdx < 0) return;
      const vp = Math.max(1, this.#lastBottomViewportRows);
      let off = this.#bottomScrollOffset;
      if (selIdx < off) off = selIdx;
      else if (selIdx >= off + vp) off = selIdx - vp + 1;
      this.#bottomScrollOffset = Math.max(0, Math.min(Math.max(0, bottomRows.length - vp), off));
      this.#decisionScrollOffset = this.#bottomScrollOffset;
      return;
    }
    const treeRows = this.#buildTreeRows(width, geom.panelStartCol || 1);
    const selIdx = treeRows.findIndex((r) => r.isSelected === true);
    if (selIdx < 0) return;
    const vp = Math.max(1, this.#lastTopViewportRows);
    let off = this.#sessionScrollOffset;
    if (selIdx < off) off = selIdx;
    else if (selIdx >= off + vp) off = selIdx - vp + 1;
    this.#sessionScrollOffset = Math.max(0, Math.min(Math.max(0, treeRows.length - vp), off));
  }

  /** Flush a pending bare Escape after disambiguation timeout. */
  flushPending(opts: RightPanelHandleInputOptions): RightPanelHandleResult {
    const geom = this.geometry();
    const events = this.#parser.flushPending({
      panelFocus: this.hasPanelFocus() || opts.readOnlyMain === true,
      bracketedPasteEnabled: opts.bracketedPasteEnabled === true,
      kittyKeyboardEnabled: opts.kittyKeyboardEnabled === true,
      translateCursorReports: geom.childColOffset > 0,
    });
    return this.#applyEvents(events, opts);
  }

  /** Byte-level input entrypoint (used by `runAttach` in `op.ts`). */
  handleInputBytes(
    chunk: Uint8Array,
    opts: RightPanelHandleInputOptions,
  ): RightPanelHandleResult {
    const actions: RightPanelAction[] = [];
    const forwardChunks: Buffer[] = [];
    const forwardedMouse: RightPanelForwardedMouse[] = [];
    let dirty = false;
    let selectionChanged = false;

    this.#parser.feed(
      chunk,
      () => ({
        panelFocus: this.hasPanelFocus() || opts.readOnlyMain === true,
        bracketedPasteEnabled: opts.bracketedPasteEnabled === true,
        kittyKeyboardEnabled: opts.kittyKeyboardEnabled === true,
        translateCursorReports: this.geometry().childColOffset > 0,
      }),
      (event) => {
        const step = this.#handleSingleEvent(event, opts);
        if (step.dirty) dirty = true;
        if (step.selectionChanged) selectionChanged = true;
        if (step.actions.length > 0) actions.push(...step.actions);
        if (step.forwardBytes && step.forwardBytes.length > 0) {
          forwardChunks.push(step.forwardBytes);
        }
        if (step.forwardedMouse) forwardedMouse.push(step.forwardedMouse);
      },
    );

    if (dirty) this.paint();
    if (selectionChanged) this.#onSelectionChange?.();
    if (forwardChunks.length > 0) {
      const merged = Buffer.concat(forwardChunks);
      return {
        consumed: false,
        forwardBytes: merged,
        forward: merged.toString("utf8"),
        actions,
        ...(forwardedMouse.length > 0 ? { forwardedMouse } : {}),
      };
    }
    return { consumed: true, actions };
  }

  /** String-based entrypoint kept backwards-compatible for unit tests. */
  handleInput(
    data: string,
    opts: RightPanelHandleInputOptions,
  ): RightPanelHandleResult {
    return this.handleInputBytes(Buffer.from(data, "utf8"), opts);
  }

  #applyEvents(
    events: readonly PanelInputEvent[],
    opts: RightPanelHandleInputOptions,
  ): RightPanelHandleResult {
    const actions: RightPanelAction[] = [];
    const forwardChunks: Buffer[] = [];
    let dirty = false;
    let selectionChanged = false;
    for (const event of events) {
      const step = this.#handleSingleEvent(event, opts);
      if (step.dirty) dirty = true;
      if (step.selectionChanged) selectionChanged = true;
      if (step.actions.length > 0) actions.push(...step.actions);
      if (step.forwardBytes && step.forwardBytes.length > 0) {
        forwardChunks.push(step.forwardBytes);
      }
    }
    if (dirty) this.paint();
    if (selectionChanged) this.#onSelectionChange?.();
    if (forwardChunks.length > 0) {
      const merged = Buffer.concat(forwardChunks);
      return {
        consumed: false,
        forwardBytes: merged,
        forward: merged.toString("utf8"),
        actions,
      };
    }
    return { consumed: true, actions };
  }

  #handleSingleEvent(
    event: PanelInputEvent,
    opts: RightPanelHandleInputOptions,
  ): {
    dirty: boolean;
    selectionChanged?: boolean;
    actions: RightPanelAction[];
    forwardBytes?: Buffer;
    forwardedMouse?: RightPanelForwardedMouse;
  } {
    if (event.type === "detach") {
      return { dirty: false, actions: [{ type: "detach" }] };
    }
    if (event.type === "toggle") {
      this.toggle();
      return { dirty: false, actions: [{ type: "toggle" }] };
    }
    if (event.type === "forward") {
      return { dirty: false, actions: [], forwardBytes: event.bytes };
    }
    if (event.type === "cpr") {
      const geom = this.geometry();
      const translated = translateCursorReportForChild(geom, event.row, event.col);
      const reply = `\x1b[${event.privateFlag ? "?" : ""}${translated.row};${translated.col}R`;
      return { dirty: false, actions: [], forwardBytes: Buffer.from(reply, "latin1") };
    }
    if (event.type === "sgr-mouse") {
      return this.#handleMouseEvent(event.event, event.raw, opts);
    }
    if (opts.readOnlyMain && !this.#overlay) {
      if (event.type === "page") {
        return { dirty: false, actions: [{ type: "transcript-page", up: event.direction === "up" }] };
      }
      if (event.type === "escape") return { dirty: false, actions: [{ type: "close-transcript" }] };
    }

    // Remaining events are panel-focus keyboard events.
    if (!this.hasPanelFocus()) {
      return { dirty: false, actions: [] };
    }

    if (this.#overlay) {
      // The overlay owns the keyboard while it is up (cards, recovery view).
      this.#overlay.handleKey(event);
      return { dirty: true, actions: [] };
    }

    if (event.type === "escape") {
      if (this.#slashPrompt !== undefined) {
        this.#slashPrompt = undefined;
        this.#notice = undefined;
        return { dirty: true, actions: [] };
      }
      this.#focus = false;
      this.#barSelectionActive = false;
      this.#focusZone = "tree";
      this.#notice = undefined;
      return { dirty: true, selectionChanged: true, actions: [] };
    }

    // Active slash prompt (`/s`, `/d`, `/t`, `/a`, `/c`, `/gw` + Enter, unknown `/x`).
    if (this.#slashPrompt !== undefined) {
      if (event.type === "backspace") {
        if (this.#slashPrompt.length <= 1) {
          this.#slashPrompt = undefined;
        } else {
          this.#slashPrompt = this.#slashPrompt.slice(0, -1);
        }
        return { dirty: true, actions: [] };
      }
      if (event.type === "enter") {
        if (this.#slashPrompt === "/gw") {
          this.#slashPrompt = undefined;
          this.#notice = "/gw: not in L0.5 (lot L7)";
          return { dirty: true, actions: [] };
        }
        const unknown = this.#slashPrompt;
        this.#slashPrompt = undefined;
        this.#notice = `commande inconnue : ${unknown}`;
        return { dirty: true, actions: [] };
      }
      if (event.type === "char") {
        const next = this.#slashPrompt + event.char;
        if (next === "/s") {
          this.#slashPrompt = undefined;
          this.#notice = undefined;
          this.#focusZone = "tree";
          this.view = "sessions";
          return {
            dirty: true,
            selectionChanged: true,
            actions: [{ type: "select-view", view: "sessions" }],
          };
        }
        if (next === "/d") {
          this.#slashPrompt = undefined;
          this.#notice = undefined;
          this.#bottomView = "decisions";
          this.view = "decisions";
          this.#selectedBottomIndex = 0;
          this.#bottomScrollOffset = 0;
          return {
            dirty: true,
            selectionChanged: true,
            actions: [{ type: "select-view", view: "decisions" }],
          };
        }
        if (next === "/t") {
          this.#slashPrompt = undefined;
          this.#notice = undefined;
          this.#bottomView = "track";
          this.view = "track";
          this.#selectedBottomIndex = 0;
          this.#bottomScrollOffset = 0;
          return {
            dirty: true,
            selectionChanged: true,
            actions: [{ type: "select-view", view: "track" }],
          };
        }
        if (next === "/a") {
          this.#slashPrompt = undefined;
          this.#notice = "/a: not in L0.5 (lot L5)";
          return { dirty: true, actions: [] };
        }
        if (next === "/c") {
          this.#slashPrompt = undefined;
          const projects = this.#resolveSelectedScope()?.workspaceProjectsInScope;
          const cwd = projects ? (projects.size === 1 ? [...projects][0] : undefined) : process.cwd();
          return { dirty: true, actions: [{ type: "open-chat", cwd }] };
        }
        if (next === "/g" || next === "/gw") {
          this.#slashPrompt = next;
          return { dirty: true, actions: [] };
        }
        this.#slashPrompt = undefined;
        this.#notice = `commande inconnue : ${next}`;
        return { dirty: true, actions: [] };
      }
      return { dirty: false, actions: [] };
    }

    if (event.type === "char") {
      if (event.char === "/") {
        this.#slashPrompt = "/";
        this.#notice = undefined;
        return { dirty: true, actions: [] };
      }
      if (event.char === "k") {
        return this.#moveSelection(-1);
      }
      if (event.char === "j") {
        return this.#moveSelection(1);
      }
      if (this.#resizable && (event.char === "+" || event.char === "-")) {
        return this.#resizeBy(event.char === "+" ? RIGHT_PANEL_WIDTH_STEP : -RIGHT_PANEL_WIDTH_STEP);
      }
      if (event.char === "f" && this.#bottomView === "track") {
        return this.#toggleClosedTrack();
      }
      if (event.char === "K" || event.char === "J") {
        // Move the separator up (K: larger bottom zone) or down (J).
        return this.#resizeBottomBy(
          event.char === "K" ? RIGHT_PANEL_BOTTOM_STEP_PERCENT : -RIGHT_PANEL_BOTTOM_STEP_PERCENT,
        );
      }
      if (event.char === "a" && this.#groupRestorable && this.#focusZone === "tree") {
        const cur = this.#treeEntries()[this.#treeCursor];
        const curTab =
          cur && "tab" in cur ? cur.tab : cur?.kind === "portfolio" ? cur.title : undefined;
        return this.#toggleRestorableArchive(cur?.groupKey, curTab);
      }
      if (event.char === " ") {
        if (this.#focusZone === "tree") {
          return this.#toggleTreeSelection("toggle");
        }
        return { dirty: false, actions: [] };
      }
      if (event.char >= "1" && event.char <= "9") {
        // r2 §2.3 & ARCH.md §1 L1.3: digits activate only from visible sessions.
        const index = Number(event.char) - 1;
        const target = this.#visibleActiveSessions()[index];
        if (!target) return { dirty: false, actions: [] };
        this.#focusZone = "tree";
        const entries = this.#treeEntries();
        const activeWs = this.#snapshot.workspaces[this.activeTabIndex];
        const activeGroupKey = activeWs ? workspaceKeyOf(activeWs) : undefined;
        const match = entries.find(
          (e) =>
            e.kind === "agent" &&
            (activeGroupKey === undefined || e.groupKey === activeGroupKey) &&
            (e.agent.sessionId === target.id || e.agent.agentKey === target.id),
        );
        if (match) {
          this.#selectTreeNode(match.nodeKey);
        } else {
          this.#selectedSession = index;
          this.#selectedRestorable = undefined;
          this.#selectedPortfolio = undefined;
          this.#selectedExtra = undefined;
        }
        this.#barSelectionActive = true;
        this.#ensureSelectedRowVisible();
        return {
          dirty: true,
          selectionChanged: true,
          actions: [{ type: "activate-session", index, sessionId: target.id }],
        };
      }
      return { dirty: false, actions: [] };
    }

    if (event.type === "tab") {
      this.#focusZone = "tree";
      const sorted = this.#visiblePortfolioGroups().map(({ group }) => group);
      const n = sorted.length;
      if (n > 0) {
        const currentWs = this.#snapshot.workspaces[this.activeTabIndex];
        const currentSortedIdx = currentWs
          ? sorted.findIndex((w) => workspaceKeyOf(w) === workspaceKeyOf(currentWs))
          : -1;
        const baseIdx = currentSortedIdx >= 0 ? currentSortedIdx : 0;
        const nextSortedIdx = event.shift ? (baseIdx - 1 + n) % n : (baseIdx + 1) % n;
        const nextWs = sorted[nextSortedIdx]!;
        const rawIdx = this.#snapshot.workspaces.indexOf(nextWs);
        this.activeTabIndex = rawIdx >= 0 ? rawIdx : 0;
        this.#selectedSession = 0;
        this.#selectedRestorable = undefined;
        this.#selectedExtra = undefined;
        this.#focusPortfolioNode(workspaceKeyOf(nextWs));
      }
      this.#notice = undefined;
      return {
        dirty: true,
        selectionChanged: true,
        actions: [{ type: "select-tab", index: this.activeTabIndex }],
      };
    }

    if (event.type === "page") {
      return this.#pageFocusedZone(event.direction);
    }

    if (event.type === "nav") {
      if (event.shift === true && (event.direction === "up" || event.direction === "down")) {
        return this.#resizeBottomBy(
          event.direction === "up" ? RIGHT_PANEL_BOTTOM_STEP_PERCENT : -RIGHT_PANEL_BOTTOM_STEP_PERCENT,
        );
      }
      if (event.direction === "up") return this.#moveSelection(-1);
      if (event.direction === "down") return this.#moveSelection(1);
      if (this.#focusZone === "tree") {
        if (event.direction === "right") return this.#toggleTreeSelection("expand");
        if (event.direction === "left") return this.#toggleTreeSelection("collapse");
      }
      return { dirty: false, actions: [] };
    }

    if (event.type === "enter") {
      return this.#activateSelected();
    }

    return { dirty: false, actions: [] };
  }

  #toggleTreeSelection(
    mode: "toggle" | "expand" | "collapse",
  ): { dirty: boolean; selectionChanged?: boolean; actions: RightPanelAction[] } {
    const entries = this.#treeEntries();
    const cur = entries[this.#treeCursor];
    if (!cur) return { dirty: false, actions: [] };

    if (cur.kind === "portfolio") {
      if (!cur.isPersistent && cur.groupKey !== "view:inactifs") return { dirty: false, actions: [] };
      const nextOpen = mode === "toggle" ? !cur.expanded : mode === "expand";
      if (nextOpen === cur.expanded) return { dirty: false, actions: [] };
      if (cur.groupKey === "view:inactifs") {
        this.setConsultationGroupOpen(cur.groupKey, nextOpen);
        return { dirty: true, actions: [] };
      }
      if (this.#consultationMode) {
        this.#consultationExpandedGroups.set(cur.groupKey, nextOpen);
      }
      this.#clampSelection();
      this.#ensureSelectedRowVisible();
      return {
        dirty: true,
        selectionChanged: true,
        actions: [
          {
            type: "toggle-portfolio",
            tab: cur.title,
            ...(cur.explicitGroupKey !== undefined ? { groupKey: cur.explicitGroupKey } : {}),
            open: nextOpen,
          },
        ],
      };
    }

    const repo = cur.kind === "workspace" || cur.kind === "agent" ? cur.repo : undefined;
    if (repo) {
      if (cur.kind === "agent" && !conductorHasChildren(cur.agent, repo)) {
        return { dirty: false, actions: [] };
      }
      const nextExp = mode === "toggle" ? !repo.expanded : mode === "expand";
      if (nextExp === repo.expanded) return { dirty: false, actions: [] };
      const collapseKey = `${cur.groupKey}\u0000${repo.key}`;
      if (nextExp) this.#collapsedWorkspaces.delete(collapseKey);
      else this.#collapsedWorkspaces.add(collapseKey);
      this.#clampSelection();
      this.#ensureSelectedRowVisible();
      return {
        dirty: true,
        actions: [
          {
            type: "toggle-workspace",
            groupKey: cur.groupKey,
            workspace: repo.name,
            expanded: nextExp,
          },
        ],
      };
    }

    if (cur.kind === "agent") {
      const hasChildren = cur.agent.delegatedChildren.length > 0;
      if (!hasChildren) return { dirty: false, actions: [] };
      const delegKey = cur.agent.sessionId ?? cur.agent.agentKey;
      const nextExp = mode === "toggle" ? !cur.delegatedExpanded : mode === "expand";
      if (nextExp === cur.delegatedExpanded) return { dirty: false, actions: [] };
      if (nextExp) this.#expandedDelegatedSessions.add(delegKey);
      else this.#expandedDelegatedSessions.delete(delegKey);
      this.#clampSelection();
      this.#ensureSelectedRowVisible();
      return {
        dirty: true,
        actions: [
          {
            type: "toggle-delegated-expander",
            sessionId: delegKey,
            expanded: nextExp,
          },
        ],
      };
    }

    if (cur.kind === "subagent") {
      if (mode === "collapse") {
        const parentIdx = entries.findIndex(
          (e) =>
            e.kind === "agent" &&
            e.groupKey === cur.groupKey &&
            e.agent.agentKey === cur.parentAgentKey,
        );
        if (parentIdx >= 0) {
          this.#selectTreeNode(entries[parentIdx]!.nodeKey);
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
      }
      return { dirty: false, actions: [] };
    }

    if (cur.kind === "restorable-expander") {
      const nextExp = mode === "toggle" ? !cur.expanded : mode === "expand";
      if (nextExp === cur.expanded) return { dirty: false, actions: [] };
      if (nextExp) this.#expandedRestorable.add(cur.groupKey);
      else this.#expandedRestorable.delete(cur.groupKey);
      this.#clampSelection();
      this.#ensureSelectedRowVisible();
      return {
        dirty: true,
        actions: [
          {
            type: "toggle-restorable-expander",
            tab: cur.tab,
            groupKey: cur.groupKey,
            expanded: nextExp,
          },
        ],
      };
    }

    if (cur.kind === "restorable-archive") {
      return this.#toggleRestorableArchive(cur.groupKey, cur.tab);
    }

    return { dirty: false, actions: [] };
  }

  /**
   * Move the separator to row `y` while dragging: the bottom zone takes the
   * rows from the separator to its last row (20–50 % of the panel). With
   * `commit`, the gesture ends and the share is to be remembered.
   */
  #dragBottomTo(y: number, commit: boolean): { dirty: boolean; actions: RightPanelAction[] } {
    const panelRows = this.#lastPanelRows;
    let changed = false;
    if (panelRows > 0) {
      const lastContentRow = panelRows - this.#lastFooterRows;
      const zoneRows = lastContentRow - y;
      changed = this.setBottomPercent((zoneRows * 100) / panelRows);
    }
    if (!commit) {
      return {
        dirty: changed,
        actions: changed
          ? [{ type: "resize-bottom", percent: this.#bottomPercent, commit: false }]
          : [],
      };
    }
    const drag = this.#bottomDrag;
    this.#bottomDrag = undefined;
    if (drag?.motion) this.#stdout.write(GESTURE_MOTION_END);
    return {
      dirty: true,
      actions: [{ type: "resize-bottom", percent: this.#bottomPercent, commit: true }],
    };
  }

  /**
   * Move the vertical separator to column `x` while dragging (inc5-4 B): the
   * panel takes the columns up to it, between its minimum width and the
   * session minimum. With `commit`, the gesture ends: the session is resized
   * once and the width is to be remembered.
   */
  #dragWidthTo(x: number, commit: boolean): { dirty: boolean; actions: RightPanelAction[] } {
    const totalCols = this.#stdout.columns ?? 0;
    const desired = this.#side === "left" ? x : totalCols - x + 1;
    const room = totalCols > 0 ? totalCols - RIGHT_PANEL_MIN_CHILD_COLS : RIGHT_PANEL_ADJUST_MAX_WIDTH;
    const max = Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(RIGHT_PANEL_ADJUST_MAX_WIDTH, room));
    const next = Math.min(max, Math.max(RIGHT_PANEL_MIN_WIDTH, Math.trunc(desired)));
    const changed = next !== this.#width;
    if (changed) this.#userWidth = next;
    if (!commit) {
      return {
        dirty: changed,
        actions: changed ? [{ type: "resize-panel", width: next, commit: false }] : [],
      };
    }
    const drag = this.#widthDrag;
    this.#widthDrag = undefined;
    if (drag?.motion) this.#stdout.write(GESTURE_MOTION_END);
    return { dirty: true, actions: [{ type: "resize-panel", width: this.#width, commit: true }] };
  }

  /** Keyboard resize of the bottom zone (`K`/`J`, Shift+↑/↓), by 5 % steps. */
  #resizeBottomBy(delta: number): { dirty: boolean; actions: RightPanelAction[] } {
    if (!this.setBottomPercent(this.#bottomPercent + delta)) return { dirty: false, actions: [] };
    return {
      dirty: true,
      actions: [{ type: "resize-bottom", percent: this.#bottomPercent, commit: true }],
    };
  }

  /** PgUp/PgDn: scroll the focused zone by one viewport, selection unchanged. */
  #pageFocusedZone(direction: "up" | "down"): {
    dirty: boolean;
    actions: RightPanelAction[];
  } {
    const sign = direction === "up" ? -1 : 1;
    if (this.#focusZone === "bottom") {
      const page = Math.max(1, this.#lastBottomViewportRows - 1);
      const maxScroll = Math.max(0, this.#lastTotalBottomRows - this.#lastBottomViewportRows);
      const prev = this.#bottomScrollOffset;
      const next = Math.max(0, Math.min(maxScroll, prev + sign * page));
      this.#bottomScrollOffset = next;
      this.#decisionScrollOffset = next;
      return {
        dirty: next !== prev,
        actions: next !== prev ? [{ type: "scroll", offset: next, delta: next - prev }] : [],
      };
    }
    const page = Math.max(1, this.#lastTopViewportRows - 1);
    const maxScroll = Math.max(0, this.#lastTotalListRows - this.#lastTopViewportRows);
    const prev = this.#sessionScrollOffset;
    const next = Math.max(0, Math.min(maxScroll, prev + sign * page));
    this.#sessionScrollOffset = next;
    return {
      dirty: next !== prev,
      actions: next !== prev ? [{ type: "scroll", offset: next, delta: next - prev }] : [],
    };
  }

  /** Resize by hand; the action lets the owner of the terminal follow. */
  #resizeBy(delta: number): { dirty: boolean; actions: RightPanelAction[] } {
    const beforeGeom = this.geometry();
    const next = this.adjustWidth(delta);
    if (next === undefined) return { dirty: false, actions: [] };
    const afterGeom = this.geometry();
    if (this.isPaintActive()) {
      const freed = freedPanelColumnSpan(beforeGeom, afterGeom);
      if (freed) {
        const blank = " ".repeat(freed.width);
        let out = "\x1b[?6l\x1b[4l\x1b[0m";
        for (let row = 1; row <= afterGeom.panelRows; row += 1) {
          out += `\x1b[${row};${freed.startCol}H${blank}`;
        }
        this.#stdout.write(out);
      }
    }
    return { dirty: true, actions: [{ type: "resize-panel", width: next }] };
  }

  /** Fold or unfold the gesture-less scans of a portfolio. */
  #toggleRestorableArchive(
    targetGroupKey?: string,
    targetTab?: string,
  ): { dirty: boolean; actions: RightPanelAction[] } {
    const ws =
      targetGroupKey !== undefined
        ? this.#snapshot.workspaces.find((w) => workspaceKeyOf(w) === targetGroupKey)
        : this.#snapshot.workspaces[this.activeTabIndex];
    if (!ws || ws.open === false || groupRestorableRows(ws.restorable ?? []).archivedCount === 0) {
      return { dirty: false, actions: [] };
    }
    const wsKey = workspaceKeyOf(ws);
    const expanded = !this.#expandedArchive.has(wsKey);
    if (expanded) {
      this.#expandedArchive.add(wsKey);
      this.#expandedRestorable.add(wsKey);
    } else {
      this.#expandedArchive.delete(wsKey);
    }
    this.#clampSelection();
    return {
      dirty: true,
      actions: [
        {
          type: "toggle-restorable-archive",
          tab: targetTab ?? ws.title,
          groupKey: ws.groupKey ?? wsKey,
          expanded,
        },
      ],
    };
  }

  #moveSelection(delta: -1 | 1): {
    dirty: boolean;
    selectionChanged?: boolean;
    actions: RightPanelAction[];
  } {
    this.#notice = undefined;
    if (this.#focusZone === "bottom") {
      const scope = this.#resolveSelectedScope();
      if (!scope) return { dirty: false, actions: [] };
      if (this.#bottomView === "decisions") {
        const list = this.#scopedDecisions(scope);
        if (list.length === 0) return { dirty: false, actions: [] };
        const next = Math.max(0, Math.min(list.length - 1, this.#selectedBottomIndex + delta));
        if (next === this.#selectedBottomIndex) return { dirty: false, actions: [] };
        this.#selectedBottomIndex = next;
        this.#selectedDecision = next;
        this.#ensureSelectedRowVisible();
        const target = list[next]!;
        return {
          dirty: true,
          selectionChanged: true,
          actions: [{ type: "select-decision", index: next, decisionId: target.id }],
        };
      }
      const list = this.#trackList(scope).items;
      if (list.length === 0) return { dirty: false, actions: [] };
      const next = Math.max(0, Math.min(list.length - 1, this.#selectedBottomIndex + delta));
      if (next === this.#selectedBottomIndex) return { dirty: false, actions: [] };
      this.#selectedBottomIndex = next;
      this.#ensureSelectedRowVisible();
      return { dirty: true, selectionChanged: true, actions: [] };
    }

    const entries = this.#treeEntries();
    if (entries.length === 0) return { dirty: false, actions: [] };
    let next = this.#treeCursor + delta;
    while (next >= 0 && next < entries.length && !isTreeEntrySelectable(entries[next]!)) {
      next += delta;
    }
    if (next < 0 || next >= entries.length || next === this.#treeCursor) {
      return { dirty: false, actions: [] };
    }
    const target = entries[next]!;
    this.#selectTreeNode(target.nodeKey);
    this.#barSelectionActive = true;
    this.#ensureSelectedRowVisible();

    if (target.kind === "agent") {
      return {
        dirty: true,
        selectionChanged: true,
        actions: [
          {
            type: "select-session",
            index: target.agent.sessionIndex ?? 0,
            sessionId: target.agent.sessionId ?? target.agent.agentKey,
          },
        ],
      };
    }
    if (target.kind === "workspace") {
      return {
        dirty: true,
        selectionChanged: true,
        actions: [
          {
            type: "select-workspace",
            groupKey: target.groupKey,
            workspace: target.workspaceName,
          },
        ],
      };
    }
    if (target.kind === "subagent") {
      return {
        dirty: true,
        selectionChanged: true,
        actions: [
          {
            type: "select-delegated-child",
            parentSessionId: target.parentSessionId,
            childId: target.child.id,
            ...(target.child.sessionId !== undefined
              ? { sessionId: target.child.sessionId }
              : {}),
          },
        ],
      };
    }
    return { dirty: true, selectionChanged: true, actions: [] };
  }

  #activateSelected(): { dirty: boolean; actions: RightPanelAction[] } {
    if (this.#focusZone === "bottom") {
      const scope = this.#resolveSelectedScope();
      if (!scope) return { dirty: false, actions: [] };
      if (this.#bottomView === "decisions") {
        const list = this.#scopedDecisions(scope);
        const target = list[this.#selectedBottomIndex];
        if (!target) return { dirty: false, actions: [] };
        if (target.dossierLink) {
          return {
            dirty: true,
            actions: [{ type: "open-link", target: target.dossierLink }],
          };
        }
        return {
          dirty: true,
          actions: [
            {
              type: "activate-decision",
              index: this.#selectedBottomIndex,
              decisionId: target.id,
            },
          ],
        };
      }
      return { dirty: false, actions: [] };
    }

    const entries = this.#treeEntries();
    const cur = entries[this.#treeCursor];
    if (!cur) return { dirty: false, actions: [] };

    if (cur.kind === "portfolio" || cur.kind === "workspace" || cur.kind === "restorable-expander") {
      return this.#toggleTreeSelection("toggle");
    }
    if (cur.kind === "restorable-archive") {
      return this.#toggleRestorableArchive(cur.groupKey, cur.tab);
    }
    if (cur.kind === "stopped-fold") return this.#toggleChildFold(cur.nodeKey);
    if (cur.kind === "extra") {
      if (cur.pinFoldKey) return this.#toggleChildFold(cur.pinFoldKey);
      return {
        dirty: true,
        actions: [
          {
            type: "activate-extra-row",
            sessionId: cur.sessionId,
            rowId: cur.extra.id,
          },
        ],
      };
    }
    if (cur.kind === "subagent") {
      if (cur.child.fold === true) return this.#toggleChildFold(cur.parentSessionId);
      if (isWebjobOrigin(cur.child.origin)) return { dirty: false, actions: [] }; /* no PTY to attach */
      return {
        dirty: false,
        actions: [
          {
            type: "activate-delegated-child",
            parentSessionId: cur.parentSessionId,
            childId: cur.child.id,
            ...(cur.child.sessionId !== undefined ? { sessionId: cur.child.sessionId } : {}),
          },
        ],
      };
    }
    if (cur.kind === "restorable") {
      if (cur.row.relaunch === undefined || cur.row.reason === "stopped-by-owner") {
        return { dirty: false, actions: [] };
      }
      return {
        dirty: true,
        actions: [{ type: "activate-restorable-row", key: cur.row.key }],
      };
    }
    if (cur.kind === "agent") {
      if (cur.agent.pin && !cur.repo?.seat) {
        return {
          dirty: true,
          actions: [
            {
              type: "activate-pinned-session",
              tab: cur.tab,
              ...(cur.explicitGroupKey !== undefined
                ? { groupKey: cur.explicitGroupKey }
                : {}),
              convId: cur.agent.pin.convId,
              label: cur.agent.pin.label,
              ...(cur.agent.pin.sessionId !== undefined
                ? { sessionId: cur.agent.pin.sessionId }
                : {}),
            },
          ],
        };
      }
      return {
        dirty: true,
        actions: [
          {
            type: "activate-session",
            index: cur.agent.sessionIndex ?? 0,
            sessionId: cur.agent.sessionId ?? cur.agent.agentKey,
          },
        ],
      };
    }
    return { dirty: false, actions: [] };
  }

  /** 0-based session cell under `event`, clamped to the session zone. */
  #sessionCell(
    event: SgrMouseEvent,
    geom: PanelGeometry,
    statusBarActive: boolean,
  ): { row: number; col: number } {
    const totalRows = this.#stdout.rows ?? 0;
    const childRows = Math.max(1, statusBarActive ? totalRows - 1 : totalRows);
    const childX = geom.childCols > 0 ? outerColToChildCol(geom, event.x) : event.x;
    return {
      row: Math.max(0, Math.min(childRows - 1, event.y - 1)),
      col: Math.max(0, childX - 1),
    };
  }

  #handleMouseEvent(
    event: SgrMouseEvent,
    _raw: Buffer,
    opts: RightPanelHandleInputOptions,
  ): {
    dirty: boolean;
    selectionChanged?: boolean;
    actions: RightPanelAction[];
    forwardBytes?: Buffer;
    forwardedMouse?: RightPanelForwardedMouse;
  } {
    const effectiveMode: MouseTrackingMode | null =
      opts.localMain === true
        ? null
        : opts.cliMouseMode !== undefined
          ? opts.cliMouseMode
          : opts.cliMouseEnabled
            ? 1000
            : null;
    const effectiveEncoding: MouseEncoding = opts.cliMouseEncoding ?? "sgr";
    const statusBarActive =
      opts.statusBarActive !== undefined
        ? opts.statusBarActive
        : this.#isStatusBarActive
          ? this.#isStatusBarActive()
          : true;
    const totalCols = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows ?? 0;
    const geom = computePanelGeometry({
      totalCols,
      totalRows: this.#stdout.rows,
      panelWidth: this.#width,
      side: this.#side,
      enabled: true,
      open: this.#open,
      statusBarActive,
    });
    const route = routePanelMouse(
      event,
      {
        ...geom,
        totalRows,
        open: geom.panelOpen,
        statusBarActive,
        statusBarMarker: this.statusBarMarker(),
      },
      { cliMouseEnabled: effectiveMode !== null },
    );
    if (this.#bottomDrag) {
      // A separator drag owns the mouse until its release, wherever it goes.
      if (event.wheel) return { dirty: false, actions: [] };
      const isMotion = (event.button & 32) !== 0;
      return this.#dragBottomTo(event.y, !isMotion);
    }
    if (this.#widthDrag) {
      // The vertical separator drag owns the mouse until its release too.
      if (event.wheel) return { dirty: false, actions: [] };
      const isMotion = (event.button & 32) !== 0;
      return this.#dragWidthTo(event.x, !isMotion);
    }
    if (this.#sessionDrag && !(event.wheel && (opts.localMain || this.#sessionDrag.cancelled))) {
      // A session selection owns the mouse until its release, wherever it goes.
      if (event.wheel) return { dirty: false, actions: [] };
      const isMotion = (event.button & 32) !== 0;
      const cell = this.#sessionCell(event, geom, statusBarActive);
      if (isMotion) {
        return {
          dirty: false,
          actions: this.#sessionDrag.cancelled ? [] : [{ type: "session-select", phase: "extend", ...cell }],
        };
      }
      const drag = this.#sessionDrag;
      this.#sessionDrag = undefined;
      if (drag.motion) this.#stdout.write(GESTURE_MOTION_END);
      if (event.release) {
        return { dirty: false, actions: drag.cancelled ? [] : [{ type: "session-select", phase: "end", ...cell }] };
      }
      // A new press means the release was lost: the selection is dropped and
      // the press is routed as usual (panel, marker, session).
    }
    const linkClick = this.#linkClick;
    if (linkClick) {
      const sameCell = event.x === linkClick.x && event.y === linkClick.y;
      if (!event.wheel && (event.button & 32) !== 0) {
        if (!sameCell) linkClick.cancelled = true;
        return { dirty: false, actions: [] };
      }
      if (linkClick.motion && effectiveMode !== 1002 && effectiveMode !== 1003) {
        this.#stdout.write(GESTURE_MOTION_END);
      }
      if (event.wheel) {
        // The press stayed local. Keep its release local, but route scrolling.
        linkClick.cancelled = true;
        linkClick.motion = false;
      } else {
        this.#linkClick = undefined;
        if (event.release) {
          const open = !linkClick.cancelled && sameCell && route.zone === "cli" && (event.button & 3) === 0;
          return {
            dirty: false,
            actions: open ? [{ type: "session-link", ...this.#sessionCell(event, geom, statusBarActive) }] : [],
          };
        }
        // A new press replaces a gesture whose release was lost.
      }
    }
    if (route.zone === "native-selection" || route.zone === "status-bar") {
      return { dirty: false, actions: [] };
    }
    if (route.zone === "status-marker" || (!this.isOpen() && route.zone === "panel")) {
      if (!event.release && !event.wheel) {
        this.toggle();
        return { dirty: false, actions: [{ type: "toggle" }] };
      }
      return { dirty: false, actions: [] };
    }
    if (route.zone === "panel") {
      if (event.release) return { dirty: false, actions: [] };
      // Pointer motion over the panel is never a click.
      if ((event.button & 32) !== 0 && !event.wheel) return { dirty: false, actions: [] };
      if (
        !event.wheel &&
        (event.button & 3) === 0 &&
        this.isOpen() &&
        event.x === panelColumns(geom).separatorCol
      ) {
        // Press on the vertical separator: drag it to resize the panel. The
        // session keeps its size until the release (one resize, no storm).
        const motionAlready = opts.cliMouseMode === 1002 || opts.cliMouseMode === 1003;
        if (!motionAlready) this.#stdout.write("\x1b[?1002h");
        this.#widthDrag = { motion: !motionAlready };
        return { dirty: true, actions: [] };
      }
      if (
        !this.#overlay &&
        !event.wheel &&
        (event.button & 3) === 0 &&
        this.#dividerRow !== undefined &&
        event.y === this.#dividerRow
      ) {
        // Press on the separator: drag it to resize the bottom zone. Button
        // motion reporting (?1002) is enabled for the gesture unless the
        // session already asked for it; the release alone also suffices.
        const motionAlready = opts.cliMouseMode === 1002 || opts.cliMouseMode === 1003;
        if (!motionAlready) this.#stdout.write("\x1b[?1002h");
        this.#bottomDrag = { motion: !motionAlready };
        this.#focus = true;
        this.#barSelectionActive = true;
        return { dirty: true, actions: [] };
      }
      if (this.#overlay) {
        if (event.wheel) {
          const delta = (event.button & 1) === 0 ? -RIGHT_PANEL_WHEEL_STEP : RIGHT_PANEL_WHEEL_STEP;
          return { dirty: this.#overlay.handleWheel?.(delta) === true, actions: [] };
        }
        this.#focus = true;
        this.#barSelectionActive = true;
        if (event.y >= 2) this.#overlay.handleClick?.(event.y - 2);
        return { dirty: true, selectionChanged: true, actions: [] };
      }
      if (event.wheel) {
        // PANEL §9.3 & L1.5: 3 rows per notch, clamped at bounds, never leaked to CLI.
        const step = (event.button & 1) === 0 ? -RIGHT_PANEL_WHEEL_STEP : RIGHT_PANEL_WHEEL_STEP;
        if (this.#modeBarRow !== undefined && event.y > this.#modeBarRow) {
          const maxScroll = Math.max(0, this.#lastTotalBottomRows - this.#lastBottomViewportRows);
          const prev = this.#bottomScrollOffset;
          const next = Math.max(0, Math.min(maxScroll, prev + step));
          this.#bottomScrollOffset = next;
          this.#decisionScrollOffset = next;
          return {
            dirty: next !== prev,
            actions: [{ type: "scroll", offset: next, delta: next - prev }],
          };
        }
        const maxScroll = Math.max(0, this.#lastTotalListRows - this.#lastTopViewportRows);
        const prev = this.#sessionScrollOffset;
        const next = Math.max(0, Math.min(maxScroll, prev + step));
        this.#sessionScrollOffset = next;
        return {
          dirty: next !== prev,
          actions: [{ type: "scroll", offset: next, delta: next - prev }],
        };
      }
      this.#focus = true;
      this.#barSelectionActive = true;
      if (this.#resizeFooterRow !== undefined && event.y === this.#resizeFooterRow) {
        const matchedResize = this.#resizeHitSpans.find(
          (span) => event.x >= span.startCol && event.x <= span.endCol,
        );
        if (matchedResize) return this.#resizeBy(matchedResize.delta);
      }
      if (this.#modeBarRow !== undefined && event.y === this.#modeBarRow) {
        const matchedView = this.#viewHitSpans.find(
          (span) => event.x >= span.startCol && event.x <= span.endCol,
        );
        if (matchedView) {
          const nextMode = matchedView.view === "track" ? "track" : "decisions";
          this.#bottomView = nextMode;
          this.view = nextMode;
          this.#selectedBottomIndex = 0;
          this.#bottomScrollOffset = 0;
          this.#slashPrompt = undefined;
          this.#notice = undefined;
          return {
            dirty: true,
            selectionChanged: true,
            actions: [{ type: "select-view", view: nextMode }],
          };
        }
        return { dirty: false, actions: [] };
      }
      const foldZone = this.#foldHitMap.get(event.y);
      if (foldZone && event.x >= foldZone.startCol && event.x <= foldZone.endCol) {
        const fHit = foldZone.action;
        this.#focusZone = "tree";
        this.#notice = undefined;
        const clicked = this.#treeEntries()[event.y - 2 + this.#sessionScrollOffset];
        if (clicked) this.#selectTreeNode(clicked.nodeKey);
        if (fHit.type === "toggle-workspace") {
          const repo = clicked?.kind === "workspace" || clicked?.kind === "agent" ? clicked.repo : undefined;
          const collapseKey = `${fHit.groupKey}\u0000${repo?.key ?? fHit.workspace}`;
          if (fHit.expanded) this.#collapsedWorkspaces.delete(collapseKey);
          else this.#collapsedWorkspaces.add(collapseKey);
          this.#clampSelection();
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [fHit] };
        }
        if (fHit.type === "toggle-delegated-expander") {
          if (fHit.expanded) this.#expandedDelegatedSessions.add(fHit.sessionId);
          else this.#expandedDelegatedSessions.delete(fHit.sessionId);
          this.#clampSelection();
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [fHit] };
        }
      }

      const hit = this.#hitRows.get(event.y);
      if (hit) {
        if (hit.type === "toggle-stopped-fold") {
          this.#focusZone = "tree";
          this.#selectTreeNode(hit.nodeKey);
          return this.#toggleChildFold(hit.nodeKey);
        }
        if (hit.type === "select-workspace") {
          const entry = this.#treeEntries()[event.y - 2 + this.#sessionScrollOffset];
          this.#focusZone = "tree";
          this.#notice = undefined;
          if (entry?.kind === "workspace") {
            this.#selectTreeNode(entry.nodeKey);
            this.#ensureSelectedRowVisible();
          }
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "select-tab") {
          const entry = this.#treeEntries().find(
            (e) => e.kind === "portfolio" && e.wsIndex === hit.index,
          );
          this.#focusZone = "tree";
          this.#notice = undefined;
          if (entry) {
            this.#selectTreeNode(entry.nodeKey);
            this.#ensureSelectedRowVisible();
          }
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "activate-extra-row") {
          this.#focusZone = "tree";
          const entry = this.#treeEntries().find(
            (e) =>
              e.kind === "extra" &&
              e.sessionId === hit.sessionId &&
              e.extra.id === hit.rowId,
          );
          if (entry) {
            this.#selectTreeNode(entry.nodeKey);
            if (entry.kind === "extra" && entry.pinFoldKey) return this.#toggleChildFold(entry.pinFoldKey);
          } else {
            const ws = this.#snapshot.workspaces[this.activeTabIndex];
            const owner = ws?.sessions.findIndex((session) => session.id === hit.sessionId) ?? -1;
            if (owner >= 0) this.#selectedSession = owner;
            this.#selectedExtra = hit.rowId;
          }
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "select-session") {
          this.#focusZone = "tree";
          const clicked = this.#treeEntries()[event.y - 2 + this.#sessionScrollOffset];
          const entry = clicked?.kind === "agent" ? clicked : undefined;
          const alreadySelected = entry
            ? this.#selectedNodeKey === entry.nodeKey && this.#selectedExtra === undefined
            : this.#selectedSession === hit.index && this.#selectedExtra === undefined;
          if (entry) {
            this.#selectTreeNode(entry.nodeKey);
          } else {
            this.#selectedSession = hit.index;
            this.#selectedRestorable = undefined;
            this.#selectedPortfolio = undefined;
            this.#selectedExtra = undefined;
          }
          return {
            dirty: true,
            selectionChanged: true,
            actions: [
              alreadySelected || this.#clickActivates || (entry?.kind === "agent" && entry.repo !== undefined)
                ? {
                    type: "activate-session",
                    index: hit.index,
                    ...(hit.sessionId ? { sessionId: hit.sessionId } : {}),
                  }
                : hit,
            ],
          };
        }
        if (hit.type === "toggle-delegated-expander") {
          this.#focusZone = "tree";
          if (hit.expanded) this.#expandedDelegatedSessions.add(hit.sessionId);
          else this.#expandedDelegatedSessions.delete(hit.sessionId);
          this.#clampSelection();
          this.#ensureSelectedRowVisible();
          return { dirty: true, actions: [hit] };
        }
        if (hit.type === "activate-delegated-child") {
          this.#focusZone = "tree";
          this.#notice = undefined;
          const entry = this.#treeEntries().find(
            (e) =>
              e.kind === "subagent" &&
              e.parentSessionId === hit.parentSessionId &&
              e.child.id === hit.childId,
          );
          if (entry) {
            this.#selectTreeNode(entry.nodeKey);
            if (entry.kind === "subagent" && entry.child.fold === true) return this.#toggleChildFold(hit.parentSessionId);
            if (entry.kind === "subagent" && isWebjobOrigin(entry.child.origin)) return { dirty: false, actions: [] };
            this.#ensureSelectedRowVisible();
            return { dirty: true, selectionChanged: true, actions: [hit] };
          }
          return { dirty: false, actions: [hit] };
        }
        if (hit.type === "toggle-restorable-expander") {
          this.#focusZone = "tree";
          const hitWs = this.#snapshot.workspaces.find(
            (w) =>
              (hit.groupKey !== undefined && workspaceKeyOf(w) === hit.groupKey) ||
              w.title === hit.tab,
          );
          const key = hitWs ? workspaceKeyOf(hitWs) : (hit.groupKey ?? `title:${hit.tab}`);
          if (hit.expanded) this.#expandedRestorable.add(key);
          else this.#expandedRestorable.delete(key);
          const entry = this.#treeEntries().find(
            (e) => e.kind === "restorable-expander" && e.groupKey === key,
          );
          if (entry) {
            this.#selectTreeNode(entry.nodeKey);
          } else {
            const ws = this.#snapshot.workspaces[this.activeTabIndex];
            this.#selectedRestorable =
              ws && workspaceKeyOf(ws) === key ? -1 : this.#selectedRestorable;
            this.#selectedExtra = undefined;
          }
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "toggle-restorable-archive") {
          this.#focusZone = "tree";
          const hitWs = this.#snapshot.workspaces.find(
            (w) =>
              (hit.groupKey !== undefined && workspaceKeyOf(w) === hit.groupKey) ||
              w.title === hit.tab,
          );
          const key = hitWs ? workspaceKeyOf(hitWs) : (hit.groupKey ?? `title:${hit.tab}`);
          if (hit.expanded) this.#expandedArchive.add(key);
          else this.#expandedArchive.delete(key);
          this.#clampSelection();
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "toggle-portfolio") {
          const idx =
            hit.groupKey !== undefined
              ? this.#snapshot.workspaces.findIndex(
                  (ws) => workspaceKeyOf(ws) === hit.groupKey,
                )
              : this.#snapshot.workspaces.findIndex((ws) => ws.title === hit.tab);
          const ws = idx >= 0 ? this.#snapshot.workspaces[idx] : undefined;
          if (ws && workspaceKeyOf(ws) === "view:inactifs") {
            this.#focusZone = "tree";
            this.#focusPortfolioNode(workspaceKeyOf(ws));
            this.setConsultationGroupOpen(workspaceKeyOf(ws), hit.open);
            return { dirty: true, selectionChanged: true, actions: [] };
          }
          if (ws && !isPersistentPortfolioWorkspace(ws)) {
            return { dirty: false, actions: [] };
          }
          const key = ws ? workspaceKeyOf(ws) : (hit.groupKey ?? `title:${hit.tab}`);
          this.#focusZone = "tree";
          if (this.#consultationMode) {
            this.#consultationExpandedGroups.set(key, hit.open);
            if (idx >= 0) {
              this.activeTabIndex = idx;
              this.#focusPortfolioNode(key);
            }
            this.#clampSelection();
            this.#notice = undefined;
            return { dirty: true, selectionChanged: true, actions: [hit] };
          }
          if (idx >= 0) {
            this.activeTabIndex = idx;
            this.#selectedSession = 0;
            this.#focusPortfolioNode(key);
          }
          this.#notice = undefined;
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "activate-pinned-session") {
          this.#focusZone = "tree";
          const entry = this.#treeEntries().find(
            (e) =>
              e.kind === "agent" &&
              (hit.groupKey !== undefined ? e.groupKey === hit.groupKey : e.tab === hit.tab) &&
              e.agent.pin?.convId === hit.convId,
          );
          if (entry) {
            const alreadySelected = this.#selectedNodeKey === entry.nodeKey;
            this.#selectTreeNode(entry.nodeKey);
            this.#ensureSelectedRowVisible();
            this.#notice = undefined;
            const liveConductor = entry.kind === "agent" && entry.repo !== undefined && entry.agent.sessionId !== undefined;
            if (!alreadySelected && !this.#clickActivates && !liveConductor) {
              return { dirty: true, selectionChanged: true, actions: [] };
            }
            return { dirty: true, selectionChanged: true, actions: [hit] };
          }
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "activate-restorable-row") {
          // r2 §2.3: selection and activation stay separate, as for live
          // sessions — a first click only selects; the gesture (confirmed in
          // the station) fires on the second click or Enter.
          this.#focusZone = "tree";
          const entry = this.#treeEntries().find(
            (e) => e.kind === "restorable" && e.row.key === hit.key,
          );
          if (!entry || entry.kind !== "restorable") return { dirty: false, actions: [] };
          const alreadySelected =
            this.#selectedNodeKey === entry.nodeKey && this.#selectedExtra === undefined;
          this.#selectTreeNode(entry.nodeKey);
          this.#ensureSelectedRowVisible();
          if (!alreadySelected && !this.#clickActivates) {
            return { dirty: true, selectionChanged: true, actions: [] };
          }
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "toggle-track-closed") {
          this.#focusZone = "bottom";
          return this.#toggleClosedTrack();
        }
        if (hit.type === "select-track-item") {
          // A row clicked on its title takes the keyboard, so that the arrows
          // then walk the visible items from there.
          this.#focusZone = "bottom";
          this.#selectedBottomIndex = hit.index;
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "select-decision") {
          this.#focusZone = "bottom";
          const alreadySelected = this.#selectedBottomIndex === hit.index;
          this.#selectedBottomIndex = hit.index;
          this.#selectedDecision = hit.index;
          if (alreadySelected) {
            const scope = this.#resolveSelectedScope();
            const scoped = scope ? this.#scopedDecisions(scope) : [];
            const target = scoped[hit.index];
            if (target?.dossierLink) {
              return {
                dirty: true,
                actions: [{ type: "open-link", target: target.dossierLink }],
              };
            }
            return {
              dirty: true,
              actions: [
                {
                  type: "activate-decision",
                  index: hit.index,
                  ...(hit.decisionId ? { decisionId: hit.decisionId } : {}),
                },
              ],
            };
          }
          return { dirty: true, actions: [hit] };
        }
        return { dirty: true, actions: [hit] };
      }
      // A click on a row without action gives the keyboard to its zone.
      if (this.#modeBarRow !== undefined && event.y > this.#modeBarRow) {
        this.#focusZone = "bottom";
      } else if (this.#dividerRow !== undefined && event.y > 1 && event.y < this.#dividerRow) {
        this.#focusZone = "tree";
      }
      return { dirty: true, actions: [] };
    }
    // CLI zone: clicking returns keyboard focus to CLI and clears panel bar selection;
    // forward transcoded event only if CLI subscribed.
    let focusCleared = false;
    if (!event.release && !event.wheel && (this.#focus || this.#barSelectionActive)) {
      this.#focus = false;
      this.#barSelectionActive = false;
      focusCleared = true;
    }
    if (event.wheel && !route.forwardToCli && (event.button & 32) === 0) {
      return { dirty: focusCleared, selectionChanged: focusCleared, actions: [{ type: "cli-wheel", up: (event.button & 1) === 0 }] };
    }
    if (!route.forwardToCli && !event.wheel) {
      // The session did not ask for the mouse: the pane serves the drag
      // (selection, copied) and the middle click (paste).
      const isMotion = (event.button & 32) !== 0;
      if (!event.release && !isMotion && (event.button & 3) === 0) {
        const motionAlready = opts.cliMouseMode === 1002 || opts.cliMouseMode === 1003;
        if (!motionAlready) this.#stdout.write("\x1b[?1002h");
        this.#sessionDrag = { motion: !motionAlready };
        const cell = this.#sessionCell(event, geom, statusBarActive);
        // SGR modifier bit 16: Ctrl. A Ctrl+click without a drag opens a link.
        const ctrl = (event.button & 16) !== 0;
        return {
          dirty: focusCleared,
          selectionChanged: focusCleared,
          actions: [{ type: "session-select", phase: "start", ...cell, ...(ctrl ? { ctrl: true as const } : {}) }],
        };
      }
      if (!event.release && !isMotion && (event.button & 3) === 1) {
        return {
          dirty: focusCleared,
          selectionChanged: focusCleared,
          actions: [{ type: "session-paste" }],
        };
      }
    }
    if (
      route.forwardToCli &&
      !event.wheel &&
      !event.release &&
      (event.button & 32) === 0 &&
      (event.button & 3) === 0 &&
      (event.button & 16) !== 0 &&
      opts.sessionLinkAt !== undefined
    ) {
      // Keep a Ctrl+press on a link local until it becomes a click or a drag.
      const cell = this.#sessionCell(event, geom, statusBarActive);
      if (opts.sessionLinkAt(cell.row, cell.col)) {
        const motion = effectiveMode !== 1002 && effectiveMode !== 1003;
        if (motion) this.#stdout.write("\x1b[?1002h");
        this.#linkClick = { x: event.x, y: event.y, cancelled: false, motion };
        return {
          dirty: focusCleared,
          selectionChanged: focusCleared,
          actions: [],
        };
      }
    }
    if (route.forwardToCli) {
      const childX = route.childX ?? outerColToChildCol(geom, event.x);
      const childEvent: SgrMouseEvent = childX === event.x ? event : { ...event, x: childX };
      const encoded = transcodeSgrMouseForChild(
        childEvent,
        effectiveMode,
        effectiveEncoding,
      );
      if (encoded !== undefined && effectiveMode !== null) {
        return {
          dirty: focusCleared,
          selectionChanged: focusCleared,
          actions: [],
          forwardBytes: Buffer.from(
            encoded,
            effectiveEncoding === "x10" ? "latin1" : "utf8",
          ),
          forwardedMouse: {
            button: childEvent.button,
            x: childEvent.x,
            y: childEvent.y,
            release: childEvent.release,
            wheel: childEvent.wheel,
            motion: (childEvent.button & 32) !== 0,
            mode: effectiveMode,
            encoding: effectiveEncoding,
          },
        };
      }
    }
    return { dirty: focusCleared, selectionChanged: focusCleared, actions: [] };
  }
}

import type { MouseEncoding, MouseTrackingMode } from "./terminal-modes.js";
import { DEFAULT_PANEL_SIDE, type PanelSide } from "../config.js";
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
export const RIGHT_PANEL_AUTO_MIN_WIDTH = 32;
export const RIGHT_PANEL_AUTO_MAX_WIDTH = 64;
/** Upper bound of a width chosen by hand (keys, footer buttons, state file). */
export const RIGHT_PANEL_ADJUST_MAX_WIDTH = 120;
export const RIGHT_PANEL_WIDTH_STEP = 4;

/**
 * Proportional panel width for a terminal of `totalCols` columns: 30 % of the
 * terminal, never under 32 nor over 64 columns, and never so wide that the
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
  state: "registered" | "pending" | "running" | "throttled" | "failed" | "done";
  origin: "mcp:h2a_run" | "cli:h2a-delegate" | "h2a-subagent";
  /** Live terminal session id ONLY when uniquely bound to a verified native row, host & incarnation. */
  sessionId?: string | undefined;
  /** Verified native host + incarnation binding for click-time revalidation. */
  nativeBinding?: RightPanelDelegatedChildBinding | undefined;
  /** True when provenance/audit read was incomplete so activation is suspended (`ARCH.md §1 L2.1`). */
  activationSuspended?: boolean | undefined;
  /** Diagnostic detail for logical-only or suspended child inspection. */
  detail?: string | undefined;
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

export type RightPanelSession = Readonly<{
  id: string;
  label: string;
  status: RightPanelSessionStatus;
  delegated?: boolean;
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
  /** True when delegated provenance is degraded/unverifiable (`PANEL §4.2` => `deleg ?`). */
  delegatedDegraded?: boolean;
  /** Diagnostic reason when delegated provenance is incomplete (`ARCH.md §1 L2.1`). */
  delegatedDegradedReason?: string | undefined;
  project?: string;
  tool?: string;
  /**
   * S2: the registry `convId` equals the conversation id the plan resolved
   * (loader-computed). Absent or false ⇒ no in-place relaunch of this line.
   */
  resumeConversationVerified?: boolean | undefined;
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
  convId: string;
  label: string;
  /** Live native session id if this pinned conversation is already running. */
  sessionId?: string | undefined;
  /** Live session status if already running. */
  status?: RightPanelSessionStatus | undefined;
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
  /** Exact relaunch tokens when stopped and resolvable; absent if unresolved. */
  relaunch?: RightPanelRestorableRow["relaunch"] | undefined;
  /** Transient launch state after the owner clicks to open this session. */
  state?: RightPanelRestorableState | undefined;
  stateText?: string | undefined;
  code?: string | undefined;
  /** Diagnostic reason when unresolved (never launches a substitute). */
  reason?: string | undefined;
  /** L2: sub-agents collapsed under a live conductor in consultation (`--lazy`) mode. */
  delegatedChildren?: readonly RightPanelDelegatedChild[] | undefined;
  delegatedDegraded?: boolean | undefined;
  delegatedDegradedReason?: string | undefined;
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

export type RightPanelWorkspace = Readonly<{
  title: string;
  /** Canonical group key (`id:<ULID>`, `title:<Title>`, or synthetic `view:other`) (`ARCH.md §1 L1.1`, `§2`). */
  groupKey?: string | undefined;
  /** Configured ULID when present (`ARCH.md §2`). */
  groupId?: string | undefined;
  /** True when backed by a real `layout.groups` entry eligible for persistent actions (`ARCH.md §1 L1.3`). */
  isConfiguredGroup?: boolean | undefined;
  /** True when the configured portfolio is marked `permanent: true`. */
  permanent?: boolean | undefined;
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
  sessionId?: string;
  dossierLink?: string;
  dossierLinkClass?: RightPanelDossierLinkClass;
  isOwnerGate?: boolean;
  workspace?: string;
  /** Project name whose journal of record produced this row (`PANEL §4.3`, L1). */
  project?: string;
  /** Resolved journal-of-record directory cited on this row (`PANEL §4.3`, L1). */
  journalOfRecord?: string;
  /** Decision/question source kind (`PANEL §4.3`, L1). */
  source?: "track" | "owner-gate" | "h2a-message";
  /** ISO timestamp used for oldest-first ordering within each class (`PANEL §4.3`). */
  createdAt?: string;
  /** Stable revision key used for unseen/seen tracking across refreshes (`PANEL §4.5`). */
  revisionKey?: string;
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
  /** Per-project unreadable Track stores (`PANEL §4.3`, §11 L1). */
  decisionsDegraded?: readonly RightPanelProjectDecisionsDegraded[];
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
  | { type: "select-tab"; index: number }
  | { type: "select-view"; view: RightPanelView }
  | { type: "select-session"; index: number; sessionId?: string }
  | { type: "activate-session"; index: number; sessionId?: string }
  | { type: "toggle-delegated-expander"; sessionId: string; expanded: boolean }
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
  | { type: "resize-panel"; width: number }
  | { type: "activate-restorable-row"; key: string }
  | { type: "select-decision"; index: number; decisionId?: string }
  | { type: "activate-decision"; index: number; decisionId?: string }
  | { type: "open-link"; target: string }
  | { type: "scroll"; offset: number; delta: number };

export type RightPanelGlyphWidthOracle = (glyph: string) => number;

const GLYPHS: Record<
  RightPanelSessionStatus,
  { symbol: string; ansi: string; attention: boolean }
> = {
  running: { symbol: "●", ansi: "\x1b[32m", attention: false },
  idle: { symbol: "○", ansi: "\x1b[37m", attention: false },
  waiting: { symbol: "◐", ansi: "\x1b[34m", attention: false },
  paused: { symbol: "⏸", ansi: "\x1b[33m", attention: false },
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
  running: "o",
  idle: ".",
  waiting: "~",
  paused: "||",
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
 * (e.g. `||` for `paused`) instead of padding around a broken glyph.
 */
export function resolveStatusGlyph(
  status: RightPanelSessionStatus,
  widthOracle?: RightPanelGlyphWidthOracle,
): { symbol: string; ansi: string; attention: boolean } {
  const base = GLYPHS[status] ?? GLYPHS.unknown;
  if (!widthOracle) return base;
  const expected = panelDisplayColumns(base.symbol);
  let measured: number;
  try {
    measured = widthOracle(base.symbol);
  } catch {
    measured = -1;
  }
  if (measured !== expected) {
    return { ...base, symbol: FALLBACK_GLYPHS[status] ?? FALLBACK_GLYPHS.unknown };
  }
  return base;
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
export function buildRightPanelSnapshot(args: {
  currentSessionId?: string;
  groups: readonly {
    title: string;
    groupKey?: string | undefined;
    groupId?: string | undefined;
    isConfiguredGroup?: boolean | undefined;
    permanent?: boolean | undefined;
    readOnlyReason?: string | undefined;
    open?: boolean | undefined;
    sessionCount?: number | undefined;
    loaded?: boolean | undefined;
    hydrationState?: RightPanelWorkspaceHydrationState | undefined;
    unavailableReason?: string | undefined;
    cached?: boolean | undefined;
    members?: readonly string[] | undefined;
    pinSummary?: Readonly<{ total: number; stoppedByOwner: number; active: number }> | undefined;
    sessions: readonly RightPanelSession[];
    pinned?: readonly RightPanelPinnedRow[] | undefined;
    unsupportedSchemaVersion?: number | undefined;
    restorable?: readonly RightPanelRestorableRow[] | undefined;
    restorableHeader?: string | undefined;
  }[];
  decisions: readonly RightPanelDecision[];
  decisionsDegraded?: readonly RightPanelProjectDecisionsDegraded[];
  unattributedDelegatedDegraded?: boolean;
  restorablePlanRefused?: string | undefined;
  seenDecisionKeys?: ReadonlySet<string>;
  degraded?: boolean;
  partition?: RightPanelSnapshotPartition | undefined;
  cached?: boolean | undefined;
}): RightPanelSnapshot {
  const workspaces: RightPanelWorkspace[] = args.groups.map((g) => ({
    title: g.title,
    ...(g.groupKey !== undefined ? { groupKey: g.groupKey } : {}),
    ...(g.groupId !== undefined ? { groupId: g.groupId } : {}),
    ...(g.isConfiguredGroup !== undefined ? { isConfiguredGroup: g.isConfiguredGroup } : {}),
    ...(g.permanent !== undefined ? { permanent: g.permanent } : {}),
    ...(g.readOnlyReason !== undefined ? { readOnlyReason: g.readOnlyReason } : {}),
    ...(g.open !== undefined ? { open: g.open } : {}),
    ...(g.sessionCount !== undefined ? { sessionCount: g.sessionCount } : {}),
    ...(g.loaded !== undefined ? { loaded: g.loaded } : {}),
    ...(g.hydrationState !== undefined ? { hydrationState: g.hydrationState } : {}),
    ...(g.unavailableReason !== undefined ? { unavailableReason: g.unavailableReason } : {}),
    ...(g.cached !== undefined ? { cached: g.cached } : {}),
    ...(g.members !== undefined ? { members: g.members } : {}),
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

  return {
    workspaces,
    decisions: orderedDecisions,
    ...(decisionsDegraded ? { decisionsDegraded } : {}),
    ...(args.unattributedDelegatedDegraded === true
      ? { unattributedDelegatedDegraded: true }
      : {}),
    // S2: a refused restore plan is said once, in the foot of the station.
    ...(args.restorablePlanRefused !== undefined
      ? { restorablePlanRefused: args.restorablePlanRefused }
      : {}),
    attentionCount: countedSessionIds.size + unattributedUnseenCount,
    collapsedLit,
    degraded: args.degraded === true || (decisionsDegraded?.length ?? 0) > 0,
    ...(args.partition !== undefined ? { partition: args.partition } : {}),
    ...(args.cached !== undefined ? { cached: args.cached } : {}),
  };
}

export type TrackDecisionRow = {
  id: string;
  title: string;
  outcome?: string;
  workspace?: string;
  accountable?: string;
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
    out.push({
      id: row.id,
      title: row.title,
      kind: unanswered ? "question" : "decision",
      outcome: row.outcome,
      ...(isOwnerGate ? { isOwnerGate: true } : {}),
      ...(row.workspace ? { workspace: row.workspace } : {}),
      ...(row.sessionId ? { sessionId: row.sessionId } : {}),
      ...(typeof row.createdAt === "string" && row.createdAt ? { createdAt: row.createdAt } : {}),
      ...(derived
        ? { dossierLink: derived.link, dossierLinkClass: derived.linkClass }
        : {}),
      revisionKey: `${row.id}:${row.outcome}:${row.title}:${derived?.link ?? ""}:${unanswered ? "q" : "d"}`,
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
  handleWheel?(deltaRows: number): boolean;
  /** 0-based row inside the overlay viewport. */
  handleClick?(row: number): boolean;
}

export type RightPanelHandleInputOptions = Readonly<{
  cliMouseEnabled: boolean;
  cliMouseMode?: MouseTrackingMode | null;
  cliMouseEncoding?: MouseEncoding;
  bracketedPasteEnabled?: boolean;
  kittyKeyboardEnabled?: boolean;
  statusBarActive?: boolean;
}>;

function isWideCodePoint(cp: number): boolean {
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
function truncate(text: string, width: number): string {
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
    const isMark = /\p{Mark}/u.test(raw);
    const cols =
      cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || isMark
        ? 0
        : isWideCodePoint(cp)
          ? 2
          : 1;
    tokens.push({ raw, cols, isAnsi: false, isMark });
    visible += cols;
    i += step;
  }
  if (visible <= width) {
    return text + " ".repeat(width - visible);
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
  if (used < width) out += " ".repeat(width - used);
  return out;
}

function formatSessionBadges(session: RightPanelSession): string {
  const tags: string[] = [];
  if (session.displayedHere) tags.push("ici");
  if (session.controlledElsewhere) tags.push("ailleurs");
  if (session.compatGuard) tags.push("gardée");
  if (session.draftRecovery && session.draftRecovery !== "none") {
    tags.push(session.draftRecovery === "saved-for-recovery" ? "récup" : session.draftRecovery);
  }
  if (session.draftCapability === "refused-no-draft-adapter") {
    tags.push("D:refus");
  }
  if (session.extraBadges) tags.push(...session.extraBadges);
  return tags.length > 0 ? ` [${tags.join(",")}]` : "";
}

/** Canonical reason ids of the station plan; any other reason is a raw plan code. */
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
        ? `${rawMotif} · effect.unknown`
        : "effect.unknown"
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
type RenderedListRow = Readonly<{
  text: string;
  hit?: RightPanelAction;
  isSelected?: boolean;
}>;

type ConsultationTreeEntry =
  | Readonly<{
      kind: "group";
      wsIndex: number;
      groupKey: string;
      explicitGroupKey?: string | undefined;
      title: string;
      expanded: boolean;
      isPersistent: boolean;
      permanent?: boolean | undefined;
      unsupportedSchemaVersion?: number | undefined;
      readOnlyReason?: string | undefined;
    }>
  | Readonly<{
      kind: "pin";
      wsIndex: number;
      groupKey: string;
      explicitGroupKey?: string | undefined;
      tab: string;
      pin: RightPanelPinnedRow;
    }>
  | Readonly<{
      kind: "delegated-expander";
      wsIndex: number;
      groupKey: string;
      parentSessionId: string;
      count: number;
      expanded: boolean;
      degraded: boolean;
      degradedReason?: string | undefined;
    }>
  | Readonly<{
      kind: "delegated-child";
      wsIndex: number;
      groupKey: string;
      parentSessionId: string;
      child: RightPanelDelegatedChild;
    }>
  | Readonly<{
      kind: "delegated-degraded-note";
      wsIndex: number;
      groupKey: string;
      text: string;
    }>;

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
  readonly #labels: RightPanelLabels;
  readonly #parser = new PanelInputParser();
  readonly #onOpen: (() => void) | undefined;
  readonly #onSelectionChange: (() => void) | undefined;
  readonly #restoreChildState: (() => string) | undefined;
  readonly #isStatusBarActive: (() => boolean) | undefined;
  readonly #glyphWidthOracle: RightPanelGlyphWidthOracle | undefined;
  #snapshot: RightPanelSnapshot;
  #open = false;
  #focus = false;
  #barSelectionActive = false;
  view: RightPanelView = "sessions";
  activeTabIndex = 0;
  #selectedSession = 0;
  #selectedDecision = 0;
  #sessionScrollOffset = 0;
  #decisionScrollOffset = 0;
  #lastViewportRows = 1;
  #lastTotalListRows = 0;
  #expandedDelegatedSessions = new Set<string>();
  /** S2: expanded restorable sections, by tab title. */
  #expandedRestorable = new Set<string>();
  /** Tabs whose gesture-less scans are unfolded (folded by default). */
  #expandedArchive = new Set<string>();
  /** Consultation mode: in-memory expand/collapse overrides per group title (read-only). */
  #consultationExpandedGroups = new Map<string, boolean>();
  /** Consultation mode: cursor index in the visible group/pin tree. */
  #consultationCursor = 0;
  /** Last painted geometry, used to clear freed columns on shrink/collapse/hide. */
  #lastPaintedGeometry: PanelGeometry | undefined;
  #resizeHitSpans: ResizeHitSpan[] = [];
  /**
   * S2: cursor in the restorable section of the tab (`undefined` = among the
   * live sessions; `-1` = on the expander; `>= 0` = on a restorable row).
   */
  #selectedRestorable: number | undefined;
  /** Cursor index in the portfolio list section (`undefined` when elsewhere). */
  #selectedPortfolio: number | undefined;
  #slashPrompt: string | undefined;
  #notice: string | undefined;
  #hitRows = new Map<number, RightPanelAction>();
  #overlay: RightPanelOverlay | undefined;
  /** Selected extra row of the selected session, when the cursor is on one. */
  #selectedExtra: string | undefined;
  #tabHitSpans: TabHitSpan[] = [];
  #viewHitSpans: ViewHitSpan[] = [];
  #viewFooterRow: number | undefined;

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
    resizable?: boolean;
    clickActivates?: boolean;
    groupRestorable?: boolean;
    showPortfolios?: boolean;
    consultationMode?: boolean;
    labels?: RightPanelLabels;
    onOpen?: () => void;
    onSelectionChange?: () => void;
    restoreChildState?: () => string;
    isStatusBarActive?: () => boolean;
    glyphWidthOracle?: RightPanelGlyphWidthOracle;
  }) {
    this.#stdout = opts.stdout;
    this.#side = opts.side === "right" ? "right" : DEFAULT_PANEL_SIDE;
    this.#snapshot = opts.snapshot;
    this.#fixedWidth = opts.width ?? RIGHT_PANEL_DEFAULT_WIDTH;
    this.#autoWidth = opts.width === undefined && opts.autoWidth === true;
    this.#resizable = opts.resizable === true;
    this.#userWidth =
      opts.userWidth !== undefined ? clampRightPanelUserWidth(opts.userWidth) : undefined;
    this.#clickActivates = opts.clickActivates === true;
    this.#groupRestorable = opts.groupRestorable === true;
    this.#showPortfolios = opts.showPortfolios === true;
    this.#consultationMode = opts.consultationMode === true;
    this.#labels = opts.labels ?? {};
    this.#onOpen = opts.onOpen;
    this.#onSelectionChange = opts.onSelectionChange;
    this.#restoreChildState = opts.restoreChildState;
    this.#isStatusBarActive = opts.isStatusBarActive;
    this.#glyphWidthOracle = opts.glyphWidthOracle;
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
      return true;
    }
    this.#open = false;
    this.#focus = false;
    this.#barSelectionActive = false;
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

  /** Move the cursor to a session row (and its tab) without activating it. */
  selectSessionById(sessionId: string): boolean {
    for (let tab = 0; tab < this.#snapshot.workspaces.length; tab += 1) {
      const ws = this.#snapshot.workspaces[tab]!;
      if (ws.open === false) continue;
      const index = ws.sessions.findIndex(
        (session) => session.id === sessionId,
      );
      if (index < 0) continue;
      this.activeTabIndex = tab;
      this.#selectedSession = index;
      // S2: the cursor follows the displayed live session, out of restorable.
      this.#selectedRestorable = undefined;
      this.#selectedPortfolio = undefined;
      this.#selectedExtra = undefined;
      this.#ensureSelectedRowVisible();
      this.paint();
      return true;
    }
    return false;
  }

  /** Switch the active tab to the portfolio identified by canonical key, ULID, or title. */
  selectTabByKey(keyOrTitle: string): boolean {
    let index = this.#snapshot.workspaces.findIndex((ws) => workspaceKeyOf(ws) === keyOrTitle);
    if (index < 0) {
      index = this.#snapshot.workspaces.findIndex((ws) => ws.groupId === keyOrTitle);
    }
    if (index < 0) {
      index = this.#snapshot.workspaces.findIndex((ws) => ws.title === keyOrTitle);
    }
    if (index < 0) return false;
    this.activeTabIndex = index;
    this.#selectedSession = 0;
    this.#selectedRestorable = undefined;
    this.#selectedPortfolio = undefined;
    this.#selectedExtra = undefined;
    if (this.#isConsultationActive()) {
      this.#focusConsultationTab(index);
    } else {
      this.#sessionScrollOffset = 0;
    }
    this.#clampSelection();
    this.paint();
    return true;
  }

  /** Switch the active tab to the named portfolio, if present. */
  selectTabByTitle(title: string): boolean {
    return this.selectTabByKey(title);
  }

  /**
   * Commit or clear an optimistic consultation-tree expand/collapse override
   * for `groupKey` (used by Station to cancel optimistic UI on write failure,
   * `ARCH.md §1 L1.1`).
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

  scrollOffset(): number {
    if (this.view === "sessions") return this.#sessionScrollOffset;
    if (this.view === "decisions") return this.#decisionScrollOffset;
    return 0;
  }

  tabHitSpans(): readonly TabHitSpan[] {
    return this.#tabHitSpans;
  }

  /**
   * Delegated session names for the currently selected right-panel session
   * (`PANEL §4.4`, L1). Returns `undefined` when panel is closed or deselected
   * so bottom-bar rendering restores the byte-identical count form.
   * Never reads or exposes draft D fields.
   */
  selectedDelegatedNamesForBar(): readonly string[] | "unknown" | undefined {
    if (!this.isOpen() || !this.#barSelectionActive || this.view !== "sessions") {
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
      if (override !== undefined && (override === nextOpen || (prevOpen !== undefined && prevOpen !== nextOpen))) {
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
    this.paint();
    this.#onSelectionChange?.();
  }

  /**
   * Single source of truth for visible live sessions in the active tab
   * (`ARCH.md §1 L1.3`): shared by painting, mouse hit-testing, and keyboard
   * activation/navigation. A closed portfolio hides all its sessions.
   */
  #visibleActiveSessions(): readonly RightPanelSession[] {
    if (this.view !== "sessions") return [];
    const ws = this.#snapshot.workspaces[this.activeTabIndex];
    if (!ws || ws.open === false) return [];
    return ws.sessions;
  }

  #hasPortfoliosSection(): boolean {
    return (
      this.#showPortfolios ||
      this.#snapshot.workspaces.some((w) => w.open !== undefined || w.loaded === false)
    );
  }

  /** S2: restorable rows of the active tab, whether or not they are shown. */
  #restorableRows(): readonly RightPanelRestorableRow[] {
    if (this.view !== "sessions") return [];
    const ws = this.#snapshot.workspaces[this.activeTabIndex];
    if (!ws || ws.open === false) return [];
    return this.#walkableRestorable(ws);
  }

  /**
   * Restorable rows of a tab in painted order. Without grouping (attach):
   * the plan rows as they come. With grouping (station): the useful rows,
   * then the folded scans once their line is unfolded.
   */
  #walkableRestorable(ws: RightPanelWorkspace | undefined): readonly RightPanelRestorableRow[] {
    const rows = ws?.restorable ?? [];
    if (!ws || !this.#groupRestorable) return rows;
    const grouped = groupRestorableRows(rows);
    return this.#expandedArchive.has(workspaceKeyOf(ws))
      ? [...grouped.useful, ...grouped.archivedGroups]
      : grouped.useful;
  }

  /**
   * S2: walkable restorable rows of the active tab (empty without a station
   * plan, or while its expander is collapsed so hidden rows stay
   * unselectable; the expander itself is always reachable).
   */
  #activeRestorable(): readonly RightPanelRestorableRow[] {
    const ws = this.#snapshot.workspaces[this.activeTabIndex];
    if (
      this.view !== "sessions" ||
      !ws ||
      ws.open === false ||
      !this.#expandedRestorable.has(workspaceKeyOf(ws))
    ) {
      return [];
    }
    return this.#walkableRestorable(ws);
  }

  #clampSelection(): void {
    const visibleSessions = this.#visibleActiveSessions();
    const sLen = visibleSessions.length;
    this.#selectedSession = sLen === 0 ? 0 : Math.min(this.#selectedSession, sLen - 1);
    const rLen = this.#restorableRows().length;
    if (this.#selectedRestorable !== undefined && rLen === 0) {
      this.#selectedRestorable = undefined;
    } else if (this.#selectedRestorable !== undefined && this.#selectedRestorable >= rLen) {
      this.#selectedRestorable = rLen - 1;
    }
    const dLen = this.#snapshot.decisions.length;
    this.#selectedDecision = dLen === 0 ? 0 : Math.min(this.#selectedDecision, dLen - 1);
    const pLen = this.#snapshot.workspaces.length;
    if (!this.#hasPortfoliosSection() || pLen === 0) {
      this.#selectedPortfolio = undefined;
    } else if (this.#selectedPortfolio !== undefined && this.#selectedPortfolio >= pLen) {
      this.#selectedPortfolio = pLen - 1;
    }
    if (
      this.#selectedExtra !== undefined &&
      !this.#focusableExtras(this.#selectedSession).some((row) => row.id === this.#selectedExtra)
    ) {
      this.#selectedExtra = undefined;
    }
    if (this.#isConsultationActive()) {
      const len = this.#consultationEntries().length;
      this.#consultationCursor = len === 0 ? 0 : Math.max(0, Math.min(len - 1, this.#consultationCursor));
    }
  }

  /** Activatable extra rows currently visible under a session row. */
  #focusableExtras(sessionIndex: number): RightPanelExtraRow[] {
    const session = this.#visibleActiveSessions()[sessionIndex];
    return (session?.extraRows ?? []).filter(
      (row) =>
        row.activatable === true &&
        (row.whenSelected !== true || sessionIndex === this.#selectedSession),
    );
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
    } else {
      this.#open = false;
      this.#focus = false;
      this.#barSelectionActive = false;
    }
    this.paint();
    this.#onSelectionChange?.();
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
    this.#open = false;
    this.#focus = false;
    this.#barSelectionActive = false;
    this.#lastPaintedGeometry = undefined;
    this.#parser.reset();
  }

  paint(): void {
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
      return;
    }
    const width = geom.reservedCols;
    if (width <= 0) return;
    const panelRows = geom.panelRows;
    const lines = this.#renderLines(geom.panelStartCol, width, panelRows);
    const blank = " ".repeat(width);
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
    for (let row = 1; row <= panelRows; row += 1) {
      out += `\x1b[${row};${geom.panelStartCol}H${lines[row - 1] ?? blank}\x1b[0m`;
    }
    out += this.#restoreChildState?.() ?? "";
    this.#lastPaintedGeometry = geom;
    this.#stdout.write(out);
  }

  #buildTabHeaderAndSpans(panelStartCol: number, width: number): {
    headerLine: string;
    spans: TabHitSpan[];
  } {
    if (this.#slashPrompt !== undefined) {
      return { headerLine: truncate(`${this.#slashPrompt}_`, width), spans: [] };
    }
    if (this.#notice !== undefined) {
      return { headerLine: truncate(this.#notice, width), spans: [] };
    }
    const workspaces = this.#snapshot.workspaces;
    if (workspaces.length === 0) {
      const text = this.#snapshot.degraded ? "sessions [unknown]" : "sessions";
      return { headerLine: truncate(text, width), spans: [] };
    }

    const spans: TabHitSpan[] = [];
    let colOffset = 0;
    const parts: string[] = [];
    for (let i = 0; i < workspaces.length; i += 1) {
      if (i > 0) colOffset += 1; // single-space separator
      const label = i === this.activeTabIndex ? `[${workspaces[i]!.title}]` : workspaces[i]!.title;
      const labelCols = panelDisplayColumns(label);
      if (colOffset < width && labelCols > 0) {
        const startCol = panelStartCol + colOffset;
        const endCol = panelStartCol - 1 + Math.min(width, colOffset + labelCols);
        if (endCol >= startCol) {
          spans.push({ index: i, startCol, endCol });
        }
      }
      colOffset += labelCols;
      parts.push(label);
    }
    const joined = parts.join(" ");
    const full = this.#snapshot.degraded ? `${joined} [unknown]` : joined;
    return { headerLine: truncate(full, width), spans };
  }

  #buildViewFooterAndSpans(panelStartCol: number, width: number): {
    footerLine: string;
    spans: ViewHitSpan[];
  } {
    const entries: Array<{ view: RightPanelView; token: string }> = [
      { view: "sessions", token: "/s" },
      { view: "decisions", token: "/d" },
      { view: "track", token: "/t" },
    ];
    const spans: ViewHitSpan[] = [];
    const parts: string[] = [];
    let colOffset = 0;
    for (let i = 0; i < entries.length; i += 1) {
      if (i > 0) colOffset += 1;
      const entry = entries[i]!;
      const label = entry.view === this.view ? `[${entry.token}]` : entry.token;
      const labelCols = panelDisplayColumns(label);
      if (colOffset < width && labelCols > 0) {
        const startCol = panelStartCol + colOffset;
        const endCol = panelStartCol - 1 + Math.min(width, colOffset + labelCols);
        if (endCol >= startCol) {
          spans.push({ view: entry.view, startCol, endCol });
        }
      }
      colOffset += labelCols;
      parts.push(label);
    }
    const views = parts.join(" ");
    this.#resizeHitSpans = [];
    const buttons = "[-] [+]";
    if (this.#resizable && width >= panelDisplayColumns(views) + 2 + buttons.length) {
      // Right-aligned width buttons: `[-]` narrows, `[+]` widens.
      const pad = width - panelDisplayColumns(views) - buttons.length;
      const firstCol = panelStartCol + panelDisplayColumns(views) + pad;
      this.#resizeHitSpans = [
        { delta: -RIGHT_PANEL_WIDTH_STEP, startCol: firstCol, endCol: firstCol + 2 },
        { delta: RIGHT_PANEL_WIDTH_STEP, startCol: firstCol + 4, endCol: firstCol + 6 },
      ];
      return { footerLine: `${views}${" ".repeat(pad)}${buttons}`, spans };
    }
    return { footerLine: truncate(views, width), spans };
  }

  /**
   * Help lines above the footer: the hint segments, most useful first, on at
   * most two lines. A panel too short to spare them shows none.
   */
  #hintLines(width: number, panelRows: number): string[] {
    const hints = this.#labels.hints ?? [];
    if (hints.length === 0 || panelRows < 8 || width <= 0) return [];
    const lines: string[] = [];
    let current = "";
    for (const hint of hints) {
      const candidate = current === "" ? hint : `${current} · ${hint}`;
      if (panelDisplayColumns(candidate) <= width) {
        current = candidate;
        continue;
      }
      if (current !== "") lines.push(current);
      if (lines.length === 2) return lines;
      current = hint;
    }
    if (current !== "" && lines.length < 2) lines.push(current);
    return lines;
  }

  #isConsultationActive(): boolean {
    return this.#consultationMode && this.#snapshot.workspaces.length > 0;
  }

  #isConsultationGroupExpanded(ws: RightPanelWorkspace): boolean {
    if (ws.unsupportedSchemaVersion !== undefined || ws.readOnlyReason !== undefined) return false;
    const key = workspaceKeyOf(ws);
    const override = this.#consultationExpandedGroups.get(key);
    if (override !== undefined) return override;
    return ws.open !== false;
  }

  #consultationEntries(): ConsultationTreeEntry[] {
    const entries: ConsultationTreeEntry[] = [];
    this.#snapshot.workspaces.forEach((ws, wsIndex) => {
      const groupKey = workspaceKeyOf(ws);
      const isPersistent = isPersistentPortfolioWorkspace(ws);
      const expanded = this.#isConsultationGroupExpanded(ws);
      entries.push({
        kind: "group",
        wsIndex,
        groupKey,
        ...(ws.groupKey !== undefined ? { explicitGroupKey: ws.groupKey } : {}),
        title: ws.title,
        expanded,
        isPersistent,
        ...(ws.permanent === true ? { permanent: true } : {}),
        ...(ws.unsupportedSchemaVersion !== undefined
          ? { unsupportedSchemaVersion: ws.unsupportedSchemaVersion }
          : {}),
        ...(ws.readOnlyReason !== undefined ? { readOnlyReason: ws.readOnlyReason } : {}),
      });
      if (expanded && ws.unsupportedSchemaVersion === undefined && ws.readOnlyReason === undefined) {
        for (const pin of ws.pinned ?? []) {
          entries.push({
            kind: "pin",
            wsIndex,
            groupKey,
            ...(ws.groupKey !== undefined ? { explicitGroupKey: ws.groupKey } : {}),
            tab: ws.title,
            pin,
          });
          // L2: show conductor sub-agents collapsed by default under live pinned conductors.
          const children = pin.delegatedChildren ?? [];
          const hasDelegated = children.length > 0 || pin.delegatedDegraded === true;
          if (hasDelegated && pin.sessionId !== undefined) {
            const parentSessionId = pin.sessionId;
            const subExpanded = this.#expandedDelegatedSessions.has(parentSessionId);
            entries.push({
              kind: "delegated-expander",
              wsIndex,
              groupKey,
              parentSessionId,
              count: children.length,
              expanded: subExpanded,
              degraded: pin.delegatedDegraded === true,
              ...(pin.delegatedDegradedReason !== undefined
                ? { degradedReason: pin.delegatedDegradedReason }
                : {}),
            });
            if (subExpanded) {
              for (const child of children) {
                entries.push({
                  kind: "delegated-child",
                  wsIndex,
                  groupKey,
                  parentSessionId,
                  child,
                });
              }
              if (pin.delegatedDegraded === true) {
                entries.push({
                  kind: "delegated-degraded-note",
                  wsIndex,
                  groupKey,
                  text: `      · deleg ? (${pin.delegatedDegradedReason ?? "provenance indéterminée"})`,
                });
              }
            }
          }
        }
      }
    });
    return entries;
  }

  #buildConsultationListRows(width: number): RenderedListRow[] {
    const entries = this.#consultationEntries();
    if (entries.length === 0) {
      return [{ text: truncate("(no groups)", width) }];
    }
    const cursor = Math.max(0, Math.min(entries.length - 1, this.#consultationCursor));
    const rows: RenderedListRow[] = [];
    entries.forEach((entry, rowIndex) => {
      const isSelected = rowIndex === cursor;
      if (entry.kind === "group") {
        if (entry.unsupportedSchemaVersion !== undefined) {
          const text = truncate(
            `! ${entry.title} (schemaVersion ${entry.unsupportedSchemaVersion} unsupported)`,
            width,
          );
          rows.push({
            text: isSelected ? `\x1b[7m${text}\x1b[0m` : `\x1b[33m${text}\x1b[0m`,
            isSelected,
          });
          return;
        }
        if (entry.readOnlyReason !== undefined) {
          const text = truncate(
            `! ${entry.title} (${entry.readOnlyReason})`,
            width,
          );
          rows.push({
            text: isSelected ? `\x1b[7m${text}\x1b[0m` : `\x1b[33m${text}\x1b[0m`,
            isSelected,
          });
          return;
        }
        const ws = this.#snapshot.workspaces[entry.wsIndex]!;
        const pinCount = (ws.pinned ?? []).length;
        const arrow = entry.expanded ? "▾" : "▸";
        const active = entry.wsIndex === this.activeTabIndex ? " *" : "";
        const loadingTag = ws.loaded === false || ws.hydrationState === "loading" ? " …" : "";
        const body = truncate(`${arrow} ${entry.title} (${pinCount})${loadingTag}${active}`, width);
        rows.push({
          text: isSelected ? `\x1b[7m${body}\x1b[0m` : body,
          ...(entry.isPersistent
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
            : {}),
          isSelected,
        });
        if (entry.expanded && pinCount === 0) {
          if (ws.hydrationState === "unavailable") {
            rows.push({
              text: `\x1b[33m${truncate(`  ! unavailable (${ws.unavailableReason ?? "unknown"})`, width)}\x1b[0m`,
            });
          } else if (ws.loaded === false || ws.hydrationState === "loading") {
            rows.push({
              text: `\x1b[2m${truncate("  … loading", width)}\x1b[0m`,
            });
          } else if (ws.hydrationState === "empty") {
            rows.push({
              text: `\x1b[2m${truncate("  (empty)", width)}\x1b[0m`,
            });
          }
        }
        return;
      }
      if (entry.kind === "delegated-expander") {
        const arrow = entry.expanded ? "▾" : "▸";
        const degText = entry.degradedReason ?? "provenance indéterminée";
        const raw =
          entry.count > 0 && entry.degraded
            ? `    ${arrow} ${entry.count} delegated · deleg ? (${degText})`
            : entry.count > 0
              ? `    ${arrow} ${entry.count} delegated`
              : `    ${arrow} deleg ? (${degText})`;
        const body = truncate(raw, width);
        rows.push({
          text: isSelected ? `\x1b[7m${body}\x1b[0m` : body,
          hit: {
            type: "toggle-delegated-expander",
            sessionId: entry.parentSessionId,
            expanded: !entry.expanded,
          },
          isSelected,
        });
        return;
      }
      if (entry.kind === "delegated-child") {
        const child = entry.child;
        const suspTag = child.activationSuspended ? " · suspendu" : "";
        const body = truncate(
          `      · ${child.label} (${child.tool} · ${child.state}${suspTag})`,
          width,
        );
        rows.push({
          text: isSelected ? `\x1b[7m${body}\x1b[0m` : body,
          hit: {
            type: "activate-delegated-child",
            parentSessionId: entry.parentSessionId,
            childId: child.id,
            ...(child.sessionId !== undefined ? { sessionId: child.sessionId } : {}),
          },
          isSelected,
        });
        return;
      }
      if (entry.kind === "delegated-degraded-note") {
        const body = truncate(entry.text, width);
        rows.push({
          text: isSelected ? `\x1b[7m${body}\x1b[0m` : `\x1b[33m${body}\x1b[0m`,
          isSelected,
        });
        return;
      }
      const pin = entry.pin;
      const isOwnerStopped =
        pin.stoppedByOwner === true || pin.reason === "stopped-by-owner";
      const g =
        pin.sessionId !== undefined
          ? resolveStatusGlyph(pin.status ?? "running", this.#glyphWidthOracle)
          : pin.activeElsewhere !== undefined
            ? resolveStatusGlyph("running", this.#glyphWidthOracle)
            : isOwnerStopped
              ? resolveStatusGlyph("paused", this.#glyphWidthOracle)
              : pin.state === "launching"
                ? resolveStatusGlyph("waiting", this.#glyphWidthOracle)
                : pin.state === "failed"
                  ? resolveStatusGlyph("failed", this.#glyphWidthOracle)
                  : resolveStatusGlyph("idle", this.#glyphWidthOracle);
      const tags: string[] = [];
      if (pin.displayedHere) tags.push("ici");
      if (pin.controlledElsewhere) tags.push("ailleurs");
      if (pin.activeElsewhere !== undefined && pin.sessionId === undefined) {
        tags.push("active ailleurs");
      }
      if (isOwnerStopped) {
        tags.push(
          pin.stopOutcome === "effect.unknown"
            ? "stopped-by-owner · effect.unknown"
            : "stopped-by-owner",
        );
      } else if (pin.stopOutcome === "effect.unknown") {
        tags.push("effect.unknown");
      }
      if (pin.state === "launching") tags.push(pin.stateText ?? "launching");
      else if (pin.state === "failed") tags.push(pin.stateText ?? pin.code ?? "failed");
      else if (
        !isOwnerStopped &&
        pin.reason &&
        pin.sessionId === undefined &&
        pin.activeElsewhere === undefined &&
        pin.relaunch === undefined
      ) {
        tags.push(pin.reason);
      }
      const badge = tags.length > 0 ? ` [${tags.join(",")}]` : "";
      const rawBody = `  ${g.symbol} ${pin.label}${badge}`;
      const body = truncate(rawBody, width);
      const symbolCols = panelDisplayColumns(g.symbol);
      const text = isSelected
        ? `\x1b[7m${body}\x1b[0m`
        : `  ${g.ansi}${g.symbol}\x1b[0m${truncate(` ${pin.label}${badge}`, Math.max(0, width - 2 - symbolCols))}`;
      rows.push({
        text,
        hit: {
          type: "activate-pinned-session",
          tab: entry.tab,
          ...(entry.explicitGroupKey !== undefined ? { groupKey: entry.explicitGroupKey } : {}),
          convId: pin.convId,
          label: pin.label,
          ...(pin.sessionId !== undefined ? { sessionId: pin.sessionId } : {}),
        },
        isSelected,
      });
    });
    for (const footer of this.#snapshot.footerRows ?? []) {
      rows.push({ text: truncate(footer, width) });
    }
    return rows;
  }

  #buildListRows(width: number): RenderedListRow[] {
    const rows: RenderedListRow[] = [];
    if (this.view === "sessions") {
      if (this.#isConsultationActive()) {
        return this.#buildConsultationListRows(width);
      }
      const ws = this.#snapshot.workspaces[this.activeTabIndex];
      const wsIsOpen = ws?.open !== false;
      const sessions = this.#visibleActiveSessions();
      // S2: the cursor is either among the live sessions, in restorable, or in portfolios.
      const inRestorable = this.#selectedRestorable !== undefined;
      const inPortfolios = this.#selectedPortfolio !== undefined;
      let sawSessionDelegDegraded = false;
      sessions.forEach((s, index) => {
        const g = resolveStatusGlyph(s.status, this.#glyphWidthOracle);
        const star = g.attention ? "*" : " ";
        const badges = formatSessionBadges(s);
        const rawLabel =
          s.status === "unknown"
            ? `${s.label} unknown${badges}`
            : `${s.label}${badges}`;
        const isSelected = index === this.#selectedSession && !inRestorable && !inPortfolios;
        const body = truncate(`${g.symbol}${star} ${rawLabel}`, width);
        const symbolCols = panelDisplayColumns(g.symbol);
        const text = isSelected
          ? `\x1b[7m${body}\x1b[0m`
          : `${g.ansi}${g.symbol}\x1b[0m${truncate(`${star} ${rawLabel}`, Math.max(0, width - symbolCols))}`;
        const cursorOnExtra = isSelected && this.#selectedExtra !== undefined;
        rows.push({
          text: cursorOnExtra
            ? `${g.ansi}${g.symbol}\x1b[0m${truncate(`${star} ${rawLabel}`, Math.max(0, width - symbolCols))}`
            : text,
          hit: { type: "select-session", index, sessionId: s.id },
          isSelected: isSelected && !cursorOnExtra,
        });

        for (const extra of s.extraRows ?? []) {
          if (extra.whenSelected === true && !isSelected) continue;
          const extraSelected = isSelected && this.#selectedExtra === extra.id;
          const body = truncate(`  ${extra.text}`, width);
          rows.push({
            text: extraSelected ? `\x1b[7m${body}\x1b[0m` : body,
            ...(extra.activatable === true
              ? {
                  hit: {
                    type: "activate-extra-row" as const,
                    sessionId: s.id,
                    rowId: extra.id,
                  },
                }
              : {}),
            isSelected: extraSelected,
          });
        }

        const children = s.delegatedChildren ?? [];
        const hasExpander = children.length > 0 || s.delegatedDegraded === true;
        if (s.delegatedDegraded === true) sawSessionDelegDegraded = true;
        if (hasExpander) {
          const expanded = this.#expandedDelegatedSessions.has(s.id);
          const arrow = expanded ? "▾" : "▸";
          const degReason = s.delegatedDegradedReason ?? "provenance indéterminée";
          const expLabel =
            children.length > 0 && s.delegatedDegraded
              ? `  ${arrow} ${children.length} delegated · deleg ? (${degReason})`
              : children.length > 0
                ? `  ${arrow} ${children.length} delegated`
                : `  ${arrow} deleg ? (${degReason})`;
          rows.push({
            text: truncate(expLabel, width),
            hit: {
              type: "toggle-delegated-expander",
              sessionId: s.id,
              expanded: !expanded,
            },
          });
          if (expanded) {
            for (const child of children) {
              const suspTag = child.activationSuspended ? " · suspendu" : "";
              rows.push({
                text: truncate(`    · ${child.label} (${child.tool} · ${child.state}${suspTag})`, width),
                hit: {
                  type: "activate-delegated-child",
                  parentSessionId: s.id,
                  childId: child.id,
                  ...(child.sessionId !== undefined ? { sessionId: child.sessionId } : {}),
                },
              });
            }
            if (s.delegatedDegraded) {
              rows.push({
                text: truncate(`    · deleg ? (${degReason})`, width),
              });
            }
          }
        }
      });

      // S2: one restorable expander per tab, uncapped, one motif a row (open portfolios only).
      const restorable = wsIsOpen ? (ws?.restorable ?? []) : [];
      if (ws && sessions.length === 0 && restorable.length === 0) {
        if (ws.unsupportedSchemaVersion !== undefined || ws.readOnlyReason !== undefined) {
          const reason =
            ws.unsupportedSchemaVersion !== undefined
              ? `schemaVersion ${ws.unsupportedSchemaVersion} unsupported`
              : ws.readOnlyReason!;
          rows.push({
            text: `\x1b[33m${truncate(`! quarantined (${reason})`, width)}\x1b[0m`,
          });
        } else if (ws.hydrationState === "unavailable") {
          rows.push({
            text: `\x1b[33m${truncate(`! unavailable (${ws.unavailableReason ?? "unknown"})`, width)}\x1b[0m`,
          });
        } else if (wsIsOpen && (ws.loaded === false || ws.hydrationState === "loading")) {
          rows.push({
            text: `\x1b[2m${truncate(`… loading ${ws.title}`, width)}\x1b[0m`,
          });
        } else if (!wsIsOpen) {
          const closedCount = portfolioSessionCount(ws);
          rows.push({
            text: `\x1b[2m${truncate(`(closed · ${closedCount})`, width)}\x1b[0m`,
          });
        } else if (ws.hydrationState === "empty") {
          rows.push({
            text: `\x1b[2m${truncate("(empty)", width)}\x1b[0m`,
          });
        }
      }
      if (restorable.length > 0 && ws) {
        const title = ws.title;
        const wsKey = workspaceKeyOf(ws);
        const expanded = this.#expandedRestorable.has(wsKey);
        const arrow = expanded ? "▾" : "▸";
        const expanderSelected = !inPortfolios && this.#selectedRestorable === -1;
        const header = ws.restorableHeader ?? `${restorable.length} restorable`;
        rows.push({
          text: expanderSelected
            ? `\x1b[7m${truncate(`  ${arrow} ${header}`, width)}\x1b[0m`
            : truncate(`  ${arrow} ${header}`, width),
          hit: {
            type: "toggle-restorable-expander",
            tab: title,
            ...(ws.groupKey !== undefined ? { groupKey: ws.groupKey } : {}),
            expanded: !expanded,
          },
          isSelected: expanderSelected,
        });
        if (expanded) {
          const grouped = this.#groupRestorable ? groupRestorableRows(restorable) : undefined;
          const pushRow = (row: RightPanelRestorableRow, rowIndex: number, indent: string): void => {
            const rowSelected = this.#selectedRestorable === rowIndex;
            const body = truncate(`${indent}· ${row.label} (${restorableRowDetail(row)})`, width);
            rows.push({
              text: rowSelected ? `\x1b[7m${body}\x1b[0m` : body,
              ...(row.relaunch !== undefined &&
              row.cached !== true &&
              row.reason !== "stopped-by-owner"
                ? { hit: { type: "activate-restorable-row" as const, key: row.key } }
                : {}),
              isSelected: rowSelected,
            });
          };
          if (grouped === undefined) {
            restorable.forEach((row, rowIndex) => pushRow(row, rowIndex, "    "));
          } else {
            grouped.useful.forEach((row, rowIndex) => pushRow(row, rowIndex, "    "));
            if (grouped.archivedCount > 0) {
              // The gesture-less scans stay folded behind one line.
              const archiveOpen = this.#expandedArchive.has(wsKey);
              const archiveArrow = archiveOpen ? "▾" : "▸";
              const archiveText =
                this.#labels.archivedHeader?.(grouped.archivedCount, grouped.archivedGroups.length) ??
                `${grouped.archivedCount} without a relaunch gesture`;
              rows.push({
                text: truncate(`    ${archiveArrow} ${archiveText}`, width),
                hit: {
                  type: "toggle-restorable-archive",
                  tab: title,
                  ...(ws.groupKey !== undefined ? { groupKey: ws.groupKey } : {}),
                  expanded: !archiveOpen,
                },
              });
              if (archiveOpen) {
                grouped.archivedGroups.forEach((row, groupIndex) =>
                  pushRow(row, grouped.useful.length + groupIndex, "      "),
                );
              }
            }
          }
        }
      }

      if (wsIsOpen && this.#snapshot.unattributedDelegatedDegraded && !sawSessionDelegDegraded) {
        const expanded = this.#expandedDelegatedSessions.has("__unattributed__");
        const arrow = expanded ? "▾" : "▸";
        rows.push({
          text: truncate(`  ${arrow} deleg ? (provenance indéterminée)`, width),
          hit: {
            type: "toggle-delegated-expander",
            sessionId: "__unattributed__",
            expanded: !expanded,
          },
        });
        if (expanded) {
          rows.push({
            text: truncate("    · unattributed delegation (provenance indéterminée)", width),
          });
        }
      }

      if (this.#hasPortfoliosSection() && this.#snapshot.workspaces.length > 0) {
        const pHeader = this.#labels.portfoliosHeader ?? "portfolios";
        rows.push({ text: `\x1b[2m${truncate(pHeader, width)}\x1b[0m` });
        this.#snapshot.workspaces.forEach((w, pIdx) => {
          const isOpen = w.open !== false;
          const count = portfolioSessionCount(w);
          const arrow = isOpen ? "▾" : "▸";
          const loading = w.loaded === false ? " …" : "";
          const active = isOpen && pIdx === this.activeTabIndex ? " *" : "";
          const pSelected = this.#selectedPortfolio === pIdx;
          if (w.unsupportedSchemaVersion !== undefined || w.readOnlyReason !== undefined) {
            const reason =
              w.unsupportedSchemaVersion !== undefined
                ? `schemaVersion ${w.unsupportedSchemaVersion} unsupported`
                : w.readOnlyReason!;
            const body = truncate(`! ${w.title} (${reason})`, width);
            rows.push({
              text: pSelected ? `\x1b[7m${body}\x1b[0m` : `\x1b[33m${body}\x1b[0m`,
              isSelected: pSelected,
            });
            return;
          }
          const persistent = isPersistentPortfolioWorkspace(w);
          const body = truncate(`${arrow} ${w.title} (${count})${loading}${active}`, width);
          rows.push({
            text: pSelected ? `\x1b[7m${body}\x1b[0m` : body,
            ...(persistent
              ? {
                  hit: {
                    type: "toggle-portfolio" as const,
                    tab: w.title,
                    ...(w.groupKey !== undefined ? { groupKey: w.groupKey } : {}),
                    open: !isOpen,
                  },
                }
              : {}),
            isSelected: pSelected,
          });
        });
      }

      if (sessions.length === 0 && rows.length === 0) {
        rows.push({ text: truncate("(no sessions)", width) });
      }
      for (const footer of this.#snapshot.footerRows ?? []) {
        rows.push({ text: truncate(footer, width) });
      }
      return rows;
    }

    if (this.view === "decisions") {
      const degradedProjects = this.#snapshot.decisionsDegraded ?? [];
      if (this.#snapshot.decisions.length === 0 && degradedProjects.length === 0) {
        rows.push({ text: truncate("(no pending decision)", width) });
        return rows;
      }
      this.#snapshot.decisions.forEach((d, index) => {
        const symbol = d.kind === "question" ? "?" : "◆";
        // PANEL §4.3 & §10: `*` while pending, NEVER on deferred.
        const star = d.outcome === "deferred" ? " " : "*";
        const isSelected = index === this.#selectedDecision;
        const body = truncate(`${symbol}${star} ${d.title}`, width);
        rows.push({
          text: isSelected ? `\x1b[7m${body}\x1b[0m` : body,
          hit: { type: "select-decision", index, decisionId: d.id },
          isSelected,
        });
        if (d.dossierLink) {
          const linkText =
            d.dossierLinkClass === "not-openable"
              ? `${d.dossierLink} (not openable)`
              : d.dossierLink;
          rows.push({
            text: truncate(linkText, width),
            hit: { type: "open-link", target: d.dossierLink },
          });
        }
        if (d.project || d.journalOfRecord) {
          const cite = d.project && d.journalOfRecord
            ? `  ${d.project} · ${d.journalOfRecord}`
            : `  ${d.project ?? d.journalOfRecord}`;
          rows.push({ text: truncate(cite, width) });
        }
      });
      for (const deg of degradedProjects) {
        rows.push({
          text: truncate(`· ${deg.project}: decisions unknown (?)`, width),
        });
        rows.push({
          text: truncate(`  ${deg.trackDir}`, width),
        });
      }
      return rows;
    }

    rows.push({ text: truncate("track: not in L0", width) });
    return rows;
  }

  #getCurrentScrollOffset(): number {
    if (this.view === "sessions") return this.#sessionScrollOffset;
    if (this.view === "decisions") return this.#decisionScrollOffset;
    return 0;
  }

  #setCurrentScrollOffset(next: number): void {
    if (this.view === "sessions") this.#sessionScrollOffset = next;
    else if (this.view === "decisions") this.#decisionScrollOffset = next;
  }

  #renderLines(panelStartCol: number, width: number, panelRows: number): string[] {
    const lines: string[] = [];
    this.#hitRows.clear();
    this.#tabHitSpans = [];
    this.#viewHitSpans = [];
    this.#viewFooterRow = undefined;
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
        lines.push(lit && row === mid ? `\x1b[41m${ch}\x1b[0m` : ch);
      }
      return lines;
    }

    const { headerLine, spans: tabSpans } = this.#buildTabHeaderAndSpans(panelStartCol, width);
    this.#tabHitSpans = tabSpans;
    lines.push(headerLine);

    const hasFooter = panelRows >= 3;
    const hintLines = hasFooter && !this.#overlay ? this.#hintLines(width, panelRows) : [];
    const viewportRows = hasFooter
      ? panelRows - 2 - hintLines.length
      : Math.max(1, panelRows - 1);
    if (this.#overlay) {
      const overlayLines = this.#overlay.render(width, viewportRows);
      for (let i = 0; i < viewportRows; i += 1) {
        lines.push(truncate(overlayLines[i] ?? "", width));
      }
      this.#lastViewportRows = viewportRows;
      this.#lastTotalListRows = viewportRows;
      if (hasFooter) {
        const { footerLine, spans: viewSpans } = this.#buildViewFooterAndSpans(panelStartCol, width);
        this.#viewHitSpans = viewSpans;
        this.#viewFooterRow = panelRows;
        lines.push(footerLine);
      }
      return lines;
    }
    const listRows = this.#buildListRows(width);
    this.#lastViewportRows = viewportRows;
    this.#lastTotalListRows = listRows.length;

    const maxScroll = Math.max(0, listRows.length - viewportRows);
    let offset = Math.max(0, Math.min(maxScroll, this.#getCurrentScrollOffset()));
    this.#setCurrentScrollOffset(offset);

    const visible = listRows.slice(offset, offset + viewportRows);
    for (let i = 0; i < visible.length; i += 1) {
      const item = visible[i]!;
      lines.push(item.text);
      if (item.hit) {
        this.#hitRows.set(2 + i, item.hit);
      }
    }

    if (hasFooter) {
      const blank = " ".repeat(width);
      while (lines.length < panelRows - 1 - hintLines.length) {
        lines.push(blank);
      }
      for (const hint of hintLines) {
        lines.push(`\x1b[2m${truncate(hint, width)}\x1b[0m`);
      }
      const { footerLine, spans: viewSpans } = this.#buildViewFooterAndSpans(panelStartCol, width);
      this.#viewHitSpans = viewSpans;
      this.#viewFooterRow = panelRows;
      lines.push(footerLine);
    }
    return lines;
  }

  #ensureSelectedRowVisible(): void {
    const width = Math.max(1, this.geometry().reservedCols);
    const listRows = this.#buildListRows(width);
    const selIdx = listRows.findIndex((r) => r.isSelected === true);
    if (selIdx < 0) return;
    const viewportRows = Math.max(1, this.#lastViewportRows);
    let offset = this.#getCurrentScrollOffset();
    if (selIdx < offset) {
      offset = selIdx;
    } else if (selIdx >= offset + viewportRows) {
      offset = selIdx - viewportRows + 1;
    }
    const maxScroll = Math.max(0, listRows.length - viewportRows);
    this.#setCurrentScrollOffset(Math.max(0, Math.min(maxScroll, offset)));
  }

  /** Flush a pending bare Escape after disambiguation timeout. */
  flushPending(opts: RightPanelHandleInputOptions): RightPanelHandleResult {
    const geom = this.geometry();
    const events = this.#parser.flushPending({
      panelFocus: this.hasPanelFocus(),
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
        panelFocus: this.hasPanelFocus(),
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
        this.#notice = `unknown: ${unknown}`;
        return { dirty: true, actions: [] };
      }
      if (event.type === "char") {
        const next = this.#slashPrompt + event.char;
        if (next === "/s") {
          this.#slashPrompt = undefined;
          this.#notice = undefined;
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
          this.view = "decisions";
          return {
            dirty: true,
            selectionChanged: true,
            actions: [{ type: "select-view", view: "decisions" }],
          };
        }
        if (next === "/t") {
          this.#slashPrompt = undefined;
          this.#notice = undefined;
          this.view = "track";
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
          this.#notice = "/c: not in L0.5 (lot L7)";
          return { dirty: true, actions: [] };
        }
        if (next === "/g" || next === "/gw") {
          this.#slashPrompt = next;
          return { dirty: true, actions: [] };
        }
        this.#slashPrompt = undefined;
        this.#notice = `unknown: ${next}`;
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
      if (event.char === "a" && this.#groupRestorable && this.view === "sessions") {
        return this.#toggleRestorableArchive();
      }
      if (event.char === " ") {
        if (this.view === "sessions" && this.#isConsultationActive()) {
          return this.#toggleConsultationSelection("toggle");
        }
        if (this.#selectedPortfolio !== undefined) return this.#toggleSelectedPortfolio("toggle");
        if (this.#selectedRestorable !== undefined) return this.#toggleRestorableExpander("toggle");
        return this.#toggleSelectedDelegatedExpander("toggle");
      }
      if (event.char >= "1" && event.char <= "9" && this.view === "sessions") {
        // r2 §2.3 & ARCH.md §1 L1.3: digits activate only from visible sessions.
        const index = Number(event.char) - 1;
        const target = this.#visibleActiveSessions()[index];
        if (!target) return { dirty: false, actions: [] };
        this.#selectedSession = index;
        this.#selectedRestorable = undefined;
        this.#selectedPortfolio = undefined;
        this.#selectedExtra = undefined;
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
      const n = this.#snapshot.workspaces.length;
      if (n > 0) {
        this.activeTabIndex = event.shift
          ? (this.activeTabIndex - 1 + n) % n
          : (this.activeTabIndex + 1) % n;
        this.#selectedSession = 0;
        this.#selectedRestorable = undefined;
        this.#selectedPortfolio = undefined;
        this.#selectedExtra = undefined;
        if (this.#isConsultationActive()) {
          this.#focusConsultationTab(this.activeTabIndex);
        } else {
          this.#sessionScrollOffset = 0;
        }
      }
      this.#notice = undefined;
      return {
        dirty: true,
        selectionChanged: true,
        actions: [{ type: "select-tab", index: this.activeTabIndex }],
      };
    }

    if (event.type === "nav") {
      if (event.direction === "up") return this.#moveSelection(-1);
      if (event.direction === "down") return this.#moveSelection(1);
      if (this.view === "sessions" && this.#isConsultationActive()) {
        if (event.direction === "right") return this.#toggleConsultationSelection("expand");
        if (event.direction === "left") return this.#toggleConsultationSelection("collapse");
        return { dirty: false, actions: [] };
      }
      if (this.#selectedPortfolio !== undefined) {
        if (event.direction === "right") return this.#toggleSelectedPortfolio("expand");
        if (event.direction === "left") return this.#toggleSelectedPortfolio("collapse");
        return { dirty: false, actions: [] };
      }
      if (this.#selectedRestorable !== undefined) {
        if (event.direction === "right") return this.#toggleRestorableExpander("expand");
        if (event.direction === "left") return this.#toggleRestorableExpander("collapse");
        return { dirty: false, actions: [] };
      }
      if (event.direction === "right") return this.#toggleSelectedDelegatedExpander("expand");
      if (event.direction === "left") return this.#toggleSelectedDelegatedExpander("collapse");
      return { dirty: false, actions: [] };
    }

    if (event.type === "enter") {
      return this.#activateSelected();
    }

    return { dirty: false, actions: [] };
  }

  #toggleSelectedDelegatedExpander(
    mode: "toggle" | "expand" | "collapse",
  ): { dirty: boolean; actions: RightPanelAction[] } {
    if (this.view !== "sessions") return { dirty: false, actions: [] };
    const target = this.#visibleActiveSessions()[this.#selectedSession];
    if (!target) return { dirty: false, actions: [] };
    const hasExpander =
      (target.delegatedChildren?.length ?? 0) > 0 || target.delegatedDegraded === true;
    if (!hasExpander) return { dirty: false, actions: [] };
    const currently = this.#expandedDelegatedSessions.has(target.id);
    const next =
      mode === "toggle" ? !currently : mode === "expand" ? true : false;
    if (next === currently) return { dirty: false, actions: [] };
    if (next) this.#expandedDelegatedSessions.add(target.id);
    else this.#expandedDelegatedSessions.delete(target.id);
    return {
      dirty: true,
      actions: [
        { type: "toggle-delegated-expander", sessionId: target.id, expanded: next },
      ],
    };
  }

  /** S2: toggle the restorable expander of the active tab, if it has rows. */
  #toggleRestorableExpander(mode: "toggle" | "expand" | "collapse"): {
    dirty: boolean;
    actions: RightPanelAction[];
  } {
    if (this.view !== "sessions") return { dirty: false, actions: [] };
    const ws = this.#snapshot.workspaces[this.activeTabIndex];
    if (!ws || ws.open === false || (ws.restorable ?? []).length === 0) {
      return { dirty: false, actions: [] };
    }
    const wsKey = workspaceKeyOf(ws);
    const currently = this.#expandedRestorable.has(wsKey);
    const next = mode === "toggle" ? !currently : mode === "expand";
    if (next === currently) return { dirty: false, actions: [] };
    if (next) this.#expandedRestorable.add(wsKey);
    else this.#expandedRestorable.delete(wsKey);
    return {
      dirty: true,
      actions: [
        {
          type: "toggle-restorable-expander",
          tab: ws.title,
          ...(ws.groupKey !== undefined ? { groupKey: ws.groupKey } : {}),
          expanded: next,
        },
      ],
    };
  }

  #focusConsultationTab(wsIndex: number): void {
    const entries = this.#consultationEntries();
    const rowIdx = entries.findIndex(
      (entry) => entry.kind === "group" && entry.wsIndex === wsIndex,
    );
    if (rowIdx >= 0) {
      this.#consultationCursor = rowIdx;
      this.#ensureSelectedRowVisible();
    }
  }

  #toggleConsultationSelection(
    mode: "toggle" | "expand" | "collapse",
  ): { dirty: boolean; selectionChanged?: boolean; actions: RightPanelAction[] } {
    const entries = this.#consultationEntries();
    const entry = entries[this.#consultationCursor];
    if (!entry) return { dirty: false, actions: [] };
    if (entry.kind === "delegated-expander") {
      const nextExpanded = mode === "toggle" ? !entry.expanded : mode === "expand";
      if (nextExpanded === entry.expanded) return { dirty: false, actions: [] };
      if (nextExpanded) this.#expandedDelegatedSessions.add(entry.parentSessionId);
      else this.#expandedDelegatedSessions.delete(entry.parentSessionId);
      this.#clampSelection();
      this.#ensureSelectedRowVisible();
      return {
        dirty: true,
        actions: [
          {
            type: "toggle-delegated-expander",
            sessionId: entry.parentSessionId,
            expanded: nextExpanded,
          },
        ],
      };
    }
    if (entry.kind === "delegated-child" || entry.kind === "delegated-degraded-note") {
      if (mode === "collapse") {
        const expIdx = entries.findIndex(
          (e) =>
            e.kind === "delegated-expander" &&
            e.wsIndex === entry.wsIndex &&
            (entry.kind === "delegated-child"
              ? e.parentSessionId === entry.parentSessionId
              : true),
        );
        if (expIdx >= 0 && expIdx !== this.#consultationCursor) {
          this.#consultationCursor = expIdx;
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
      }
      return { dirty: false, actions: [] };
    }
    if (entry.kind === "pin") {
      if (
        mode === "expand" &&
        entry.pin.sessionId !== undefined &&
        ((entry.pin.delegatedChildren?.length ?? 0) > 0 || entry.pin.delegatedDegraded === true)
      ) {
        if (!this.#expandedDelegatedSessions.has(entry.pin.sessionId)) {
          this.#expandedDelegatedSessions.add(entry.pin.sessionId);
          this.#ensureSelectedRowVisible();
          return {
            dirty: true,
            actions: [
              {
                type: "toggle-delegated-expander",
                sessionId: entry.pin.sessionId,
                expanded: true,
              },
            ],
          };
        }
      }
      if (mode === "collapse") {
        // Left arrow on a pin jumps back to its parent group header.
        const parentIdx = entries.findIndex(
          (e) => e.kind === "group" && e.wsIndex === entry.wsIndex,
        );
        if (parentIdx >= 0 && parentIdx !== this.#consultationCursor) {
          this.#consultationCursor = parentIdx;
          this.activeTabIndex = entry.wsIndex;
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
      }
      return { dirty: false, actions: [] };
    }
    if (!entry.isPersistent || entry.unsupportedSchemaVersion !== undefined || entry.readOnlyReason !== undefined) {
      return { dirty: false, actions: [] };
    }
    const nextExpanded = mode === "toggle" ? !entry.expanded : mode === "expand";
    if (nextExpanded === entry.expanded) return { dirty: false, actions: [] };
    this.#consultationExpandedGroups.set(entry.groupKey, nextExpanded);
    this.activeTabIndex = entry.wsIndex;
    this.#clampSelection();
    this.#ensureSelectedRowVisible();
    return {
      dirty: true,
      selectionChanged: true,
      actions: [
        {
          type: "toggle-portfolio",
          tab: entry.title,
          ...(entry.explicitGroupKey !== undefined ? { groupKey: entry.explicitGroupKey } : {}),
          open: nextExpanded,
        },
      ],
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
        // Narrowed: blank the columns handed back to the session, so no panel
        // text lingers there until the session repaints at its new width.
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

  /** Fold or unfold the gesture-less scans of the active tab. */
  #toggleRestorableArchive(): { dirty: boolean; actions: RightPanelAction[] } {
    const ws = this.#snapshot.workspaces[this.activeTabIndex];
    if (!ws || ws.open === false || groupRestorableRows(ws.restorable ?? []).archivedCount === 0) {
      return { dirty: false, actions: [] };
    }
    const wsKey = workspaceKeyOf(ws);
    const expanded = !this.#expandedArchive.has(wsKey);
    if (expanded) {
      this.#expandedArchive.add(wsKey);
      // Unfolding the scans also opens the section that holds them.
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
          tab: ws.title,
          ...(ws.groupKey !== undefined ? { groupKey: ws.groupKey } : {}),
          expanded,
        },
      ],
    };
  }

  #toggleSelectedPortfolio(
    mode: "toggle" | "expand" | "collapse",
  ): { dirty: boolean; selectionChanged?: boolean; actions: RightPanelAction[] } {
    const idx = this.#selectedPortfolio;
    if (this.view !== "sessions" || idx === undefined) {
      return { dirty: false, actions: [] };
    }
    const ws = this.#snapshot.workspaces[idx];
    if (!ws || !isPersistentPortfolioWorkspace(ws)) return { dirty: false, actions: [] };
    const isOpen = ws.open !== false;
    const nextOpen = mode === "toggle" ? !isOpen : mode === "expand";
    if (nextOpen === isOpen) return { dirty: false, actions: [] };
    if (nextOpen) {
      this.activeTabIndex = idx;
      this.#selectedSession = 0;
      this.#selectedRestorable = undefined;
      this.#selectedPortfolio = undefined;
      this.#selectedExtra = undefined;
      this.#sessionScrollOffset = 0;
    }
    return {
      dirty: true,
      selectionChanged: true,
      actions: [
        {
          type: "toggle-portfolio",
          tab: ws.title,
          ...(ws.groupKey !== undefined ? { groupKey: ws.groupKey } : {}),
          open: nextOpen,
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
    if (this.view === "sessions") {
      if (this.#isConsultationActive()) {
        const entries = this.#consultationEntries();
        if (entries.length === 0) return { dirty: false, actions: [] };
        const next = Math.max(0, Math.min(entries.length - 1, this.#consultationCursor + delta));
        if (next === this.#consultationCursor) return { dirty: false, actions: [] };
        this.#consultationCursor = next;
        const target = entries[next]!;
        this.activeTabIndex = target.wsIndex;
        this.#barSelectionActive = true;
        this.#ensureSelectedRowVisible();
        return { dirty: true, selectionChanged: true, actions: [] };
      }
      const ws = this.#snapshot.workspaces[this.activeTabIndex];
      const wsIsOpen = ws?.open !== false;
      const sessions = this.#visibleActiveSessions();
      const hasPortfolios = this.#hasPortfoliosSection() && this.#snapshot.workspaces.length > 0;

      if (this.#selectedPortfolio !== undefined) {
        if (!hasPortfolios) {
          this.#selectedPortfolio = undefined;
          return { dirty: true, actions: [] };
        }
        const pLen = this.#snapshot.workspaces.length;
        if (delta === 1) {
          const next = Math.min(pLen - 1, this.#selectedPortfolio + 1);
          if (next === this.#selectedPortfolio) return { dirty: false, actions: [] };
          this.#selectedPortfolio = next;
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
        if (this.#selectedPortfolio > 0) {
          this.#selectedPortfolio -= 1;
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
        if (wsIsOpen && this.#restorableRows().length > 0) {
          this.#selectedPortfolio = undefined;
          const activeR = this.#activeRestorable();
          this.#selectedRestorable = activeR.length > 0 ? activeR.length - 1 : -1;
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
        if (wsIsOpen && sessions.length > 0) {
          this.#selectedPortfolio = undefined;
          this.#selectedSession = sessions.length - 1;
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
        return { dirty: false, actions: [] };
      }

      // S2: the restorable section is walked after the last live session.
      if (wsIsOpen && this.#selectedRestorable !== undefined) {
        const rows = this.#activeRestorable();
        if (delta === 1 && (rows.length === 0 || this.#selectedRestorable >= rows.length - 1)) {
          if (hasPortfolios) {
            this.#selectedRestorable = undefined;
            this.#selectedPortfolio = 0;
            this.#ensureSelectedRowVisible();
            return { dirty: true, selectionChanged: true, actions: [] };
          }
          if (rows.length === 0) {
            this.#selectedRestorable = undefined;
            return { dirty: true, actions: [] };
          }
          return { dirty: false, actions: [] };
        }
        if (rows.length === 0) {
          this.#selectedRestorable = undefined;
          return { dirty: true, actions: [] };
        }
        const next =
          delta === 1
            ? Math.min(rows.length - 1, this.#selectedRestorable + 1)
            : this.#selectedRestorable - 1;
        if (delta === -1 && next < -1) {
          this.#selectedRestorable = undefined;
          return { dirty: true, selectionChanged: true, actions: [] };
        }
        if (next === this.#selectedRestorable) return { dirty: false, actions: [] };
        this.#selectedRestorable = next;
        this.#ensureSelectedRowVisible();
        return { dirty: true, selectionChanged: true, actions: [] };
      }
      if (sessions.length === 0) {
        // A restorable-only tab: the cursor starts in its section.
        if (delta === 1 && wsIsOpen && this.#restorableRows().length > 0) {
          this.#selectedRestorable = -1;
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
        if (delta === 1 && hasPortfolios) {
          this.#selectedPortfolio = 0;
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
        return { dirty: false, actions: [] };
      }
      // Activatable extra rows sit between a session row and the next one.
      const extras = this.#focusableExtras(this.#selectedSession);
      const extraIndex =
        this.#selectedExtra === undefined
          ? -1
          : extras.findIndex((row) => row.id === this.#selectedExtra);
      if (delta === 1 && extraIndex < extras.length - 1) {
        this.#selectedExtra = extras[extraIndex + 1]!.id;
        this.#ensureSelectedRowVisible();
        return { dirty: true, actions: [] };
      }
      if (delta === -1 && extraIndex >= 0) {
        this.#selectedExtra = extraIndex === 0 ? undefined : extras[extraIndex - 1]!.id;
        this.#ensureSelectedRowVisible();
        return { dirty: true, actions: [] };
      }
      const next = Math.max(0, Math.min(sessions.length - 1, this.#selectedSession + delta));
      // S2: past the last extra of the last session lies the restorable section (or portfolios).
      if (
        delta === 1 &&
        next === sessions.length - 1 &&
        next === this.#selectedSession &&
        extraIndex >= extras.length - 1
      ) {
        if (this.#restorableRows().length > 0) {
          this.#selectedExtra = undefined;
          this.#selectedRestorable = -1;
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
        if (hasPortfolios) {
          this.#selectedExtra = undefined;
          this.#selectedPortfolio = 0;
          this.#ensureSelectedRowVisible();
          return { dirty: true, selectionChanged: true, actions: [] };
        }
      }
      if (next === this.#selectedSession && this.#selectedExtra !== undefined) {
        return { dirty: false, actions: [] };
      }
      this.#selectedSession = next;
      this.#selectedExtra = undefined;
      this.#barSelectionActive = true;
      this.#ensureSelectedRowVisible();
      const target = sessions[next]!;
      return {
        dirty: true,
        selectionChanged: true,
        actions: [{ type: "select-session", index: next, sessionId: target.id }],
      };
    }
    if (this.view === "decisions") {
      const decisions = this.#snapshot.decisions;
      if (decisions.length === 0) return { dirty: false, actions: [] };
      const next = Math.max(0, Math.min(decisions.length - 1, this.#selectedDecision + delta));
      this.#selectedDecision = next;
      this.#ensureSelectedRowVisible();
      const target = decisions[next]!;
      return {
        dirty: true,
        actions: [{ type: "select-decision", index: next, decisionId: target.id }],
      };
    }
    return { dirty: false, actions: [] };
  }

  #activateSelected(): { dirty: boolean; actions: RightPanelAction[] } {
    if (this.view === "sessions") {
      if (this.#isConsultationActive()) {
        const entries = this.#consultationEntries();
        const entry = entries[this.#consultationCursor];
        if (!entry) return { dirty: false, actions: [] };
        if (entry.kind === "group") {
          return this.#toggleConsultationSelection("toggle");
        }
        if (entry.kind === "delegated-expander") {
          return this.#toggleConsultationSelection("toggle");
        }
        if (entry.kind === "delegated-child") {
          return {
            dirty: false,
            actions: [
              {
                type: "activate-delegated-child",
                parentSessionId: entry.parentSessionId,
                childId: entry.child.id,
                ...(entry.child.sessionId !== undefined
                  ? { sessionId: entry.child.sessionId }
                  : {}),
              },
            ],
          };
        }
        if (entry.kind === "delegated-degraded-note") {
          return { dirty: false, actions: [] };
        }
        return {
          dirty: true,
          actions: [
            {
              type: "activate-pinned-session",
              tab: entry.tab,
              ...(entry.explicitGroupKey !== undefined
                ? { groupKey: entry.explicitGroupKey }
                : {}),
              convId: entry.pin.convId,
              label: entry.pin.label,
              ...(entry.pin.sessionId !== undefined ? { sessionId: entry.pin.sessionId } : {}),
            },
          ],
        };
      }
      if (this.#selectedPortfolio !== undefined) {
        return this.#toggleSelectedPortfolio("toggle");
      }
      // S2: Enter in the restorable section toggles the expander or offers
      // the gesture of a relaunchable row; other rows offer nothing. The
      // expander itself stays toggleable while collapsed.
      if (this.#selectedRestorable !== undefined) {
        if (this.#selectedRestorable === -1) {
          return this.#toggleRestorableExpander("toggle");
        }
        const ws = this.#snapshot.workspaces[this.activeTabIndex];
        const rows = this.#activeRestorable();
        if (!ws || ws.open === false || rows.length === 0) return { dirty: false, actions: [] };
        const row = rows[this.#selectedRestorable];
        if (!row || row.relaunch === undefined) return { dirty: false, actions: [] };
        return { dirty: true, actions: [{ type: "activate-restorable-row", key: row.key }] };
      }
      // ARCH.md §1 L1.3: keyboard activation shares the exact visible session
      // list with paint and mouse hit-testing — a session hidden by a closed
      // portfolio can never emit `activate-session`.
      const target = this.#visibleActiveSessions()[this.#selectedSession];
      if (!target) return { dirty: false, actions: [] };
      if (this.#selectedExtra !== undefined) {
        return {
          dirty: true,
          actions: [
            { type: "activate-extra-row", sessionId: target.id, rowId: this.#selectedExtra },
          ],
        };
      }
      return {
        dirty: true,
        actions: [
          {
            type: "activate-session",
            index: this.#selectedSession,
            sessionId: target.id,
          },
        ],
      };
    }
    if (this.view === "decisions") {
      const target = this.#snapshot.decisions[this.#selectedDecision];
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
            index: this.#selectedDecision,
            decisionId: target.id,
          },
        ],
      };
    }
    return { dirty: false, actions: [] };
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
      opts.cliMouseMode !== undefined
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
        const maxScroll = Math.max(0, this.#lastTotalListRows - this.#lastViewportRows);
        const prev = this.#getCurrentScrollOffset();
        const next = Math.max(0, Math.min(maxScroll, prev + step));
        this.#setCurrentScrollOffset(next);
        return {
          dirty: next !== prev,
          actions: [{ type: "scroll", offset: next, delta: next - prev }],
        };
      }
      this.#focus = true;
      this.#barSelectionActive = true;
      if (event.y === 1) {
        const matchedTab = this.#tabHitSpans.find(
          (span) => event.x >= span.startCol && event.x <= span.endCol,
        );
        if (!matchedTab) {
          return { dirty: false, actions: [] };
        }
        this.activeTabIndex = matchedTab.index;
        this.#selectedSession = 0;
        this.#selectedRestorable = undefined;
        this.#selectedPortfolio = undefined;
        this.#selectedExtra = undefined;
        if (this.#isConsultationActive()) {
          this.#focusConsultationTab(this.activeTabIndex);
        } else {
          this.#sessionScrollOffset = 0;
        }
        this.#notice = undefined;
        return {
          dirty: true,
          selectionChanged: true,
          actions: [{ type: "select-tab", index: this.activeTabIndex }],
        };
      }
      if (this.#viewFooterRow !== undefined && event.y === this.#viewFooterRow) {
        const matchedResize = this.#resizeHitSpans.find(
          (span) => event.x >= span.startCol && event.x <= span.endCol,
        );
        if (matchedResize) return this.#resizeBy(matchedResize.delta);
        const matchedView = this.#viewHitSpans.find(
          (span) => event.x >= span.startCol && event.x <= span.endCol,
        );
        if (matchedView) {
          this.view = matchedView.view;
          this.#slashPrompt = undefined;
          this.#notice = undefined;
          return {
            dirty: true,
            selectionChanged: true,
            actions: [{ type: "select-view", view: matchedView.view }],
          };
        }
        return { dirty: false, actions: [] };
      }
      const hit = this.#hitRows.get(event.y);
      if (hit) {
        if (hit.type === "activate-extra-row") {
          const ws = this.#snapshot.workspaces[this.activeTabIndex];
          const owner = ws?.sessions.findIndex((session) => session.id === hit.sessionId) ?? -1;
          if (owner >= 0) this.#selectedSession = owner;
          this.#selectedExtra = hit.rowId;
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "select-session") {
          const alreadySelected =
            this.#selectedSession === hit.index && this.#selectedExtra === undefined;
          this.#selectedSession = hit.index;
          this.#selectedRestorable = undefined;
          this.#selectedPortfolio = undefined;
          this.#selectedExtra = undefined;
          return {
            dirty: true,
            selectionChanged: true,
            actions: [
              alreadySelected || this.#clickActivates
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
          if (hit.expanded) this.#expandedDelegatedSessions.add(hit.sessionId);
          else this.#expandedDelegatedSessions.delete(hit.sessionId);
          this.#clampSelection();
          return { dirty: true, actions: [hit] };
        }
        if (hit.type === "activate-delegated-child") {
          return { dirty: false, actions: [hit] };
        }
        if (hit.type === "toggle-restorable-expander") {
          const hitWs = this.#snapshot.workspaces.find(
            (w) =>
              (hit.groupKey !== undefined && workspaceKeyOf(w) === hit.groupKey) ||
              w.title === hit.tab,
          );
          const key = hitWs ? workspaceKeyOf(hitWs) : (hit.groupKey ?? `title:${hit.tab}`);
          if (hit.expanded) this.#expandedRestorable.add(key);
          else this.#expandedRestorable.delete(key);
          const ws = this.#snapshot.workspaces[this.activeTabIndex];
          this.#selectedRestorable =
            ws && workspaceKeyOf(ws) === key ? -1 : this.#selectedRestorable;
          this.#selectedExtra = undefined;
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "toggle-restorable-archive") {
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
          if (ws && !isPersistentPortfolioWorkspace(ws)) {
            return { dirty: false, actions: [] };
          }
          const key = ws ? workspaceKeyOf(ws) : (hit.groupKey ?? `title:${hit.tab}`);
          if (this.#isConsultationActive()) {
            this.#consultationExpandedGroups.set(key, hit.open);
            if (idx >= 0) {
              this.activeTabIndex = idx;
              this.#focusConsultationTab(idx);
            }
            this.#clampSelection();
            this.#notice = undefined;
            return { dirty: true, selectionChanged: true, actions: [hit] };
          }
          if (hit.open && idx >= 0) {
            this.activeTabIndex = idx;
            this.#selectedSession = 0;
            this.#selectedRestorable = undefined;
            this.#selectedPortfolio = undefined;
            this.#selectedExtra = undefined;
            this.#sessionScrollOffset = 0;
          } else if (idx >= 0) {
            this.#selectedPortfolio = idx;
            this.#selectedRestorable = undefined;
            this.#selectedExtra = undefined;
          }
          this.#notice = undefined;
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "activate-pinned-session") {
          const entries = this.#consultationEntries();
          const rowIdx = entries.findIndex(
            (e) =>
              e.kind === "pin" &&
              (hit.groupKey !== undefined ? e.groupKey === hit.groupKey : e.tab === hit.tab) &&
              e.pin.convId === hit.convId,
          );
          if (rowIdx >= 0) {
            const alreadySelected = this.#consultationCursor === rowIdx;
            this.#consultationCursor = rowIdx;
            this.activeTabIndex = entries[rowIdx]!.wsIndex;
            this.#notice = undefined;
            if (!alreadySelected && !this.#clickActivates) {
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
          const ws = this.#snapshot.workspaces[this.activeTabIndex];
          const index = this.#walkableRestorable(ws).findIndex((row) => row.key === hit.key);
          if (index < 0) return { dirty: false, actions: [] };
          const alreadySelected =
            this.#selectedRestorable === index && this.#selectedExtra === undefined;
          this.#selectedRestorable = index;
          this.#selectedExtra = undefined;
          // Station: one click offers the gesture (it still asks to confirm).
          if (!alreadySelected && !this.#clickActivates) {
            return { dirty: true, selectionChanged: true, actions: [] };
          }
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "select-decision") {
          const alreadySelected = this.#selectedDecision === hit.index;
          this.#selectedDecision = hit.index;
          if (alreadySelected) {
            const target = this.#snapshot.decisions[hit.index];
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

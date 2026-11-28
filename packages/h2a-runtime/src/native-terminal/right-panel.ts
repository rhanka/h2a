import type { MouseEncoding, MouseTrackingMode } from "./terminal-modes.js";

/**
 * Native right panel (L0 + L0.5a live selector foundation + L0.5b containment/mouse).
 * Reserved columns mirror the bottom status bar's reserved row: the child PTY is
 * resized to the remaining columns and the panel paints inside the reserved strip.
 * Everything here is behind a default-OFF flag; with the flag off nothing is
 * constructed and attach behaviour is byte-identical to before.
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
 * panel toggle marker (`PANEL §4.4`): 1-based inclusive columns `[startCol, endCol]`
 * matching the exact rendered token ` ${token} ` at the right edge of the bar.
 */
export function rightPanelStatusBarHitSpan(
  totalCols: number,
  marker: RightPanelBarMarkerState | undefined,
): { readonly startCol: number; readonly endCol: number } | undefined {
  const token = formatRightPanelBarMarker(marker);
  if (!token || totalCols <= 0) return undefined;
  const safeCols = Math.max(1, Math.trunc(totalCols));
  // Every character in ` ▸▸ `, ` ▸▸* `, ` ▸▸? ` is 1 display column.
  const width = [...` ${token} `].length;
  const startCol = Math.max(1, safeCols - width + 1);
  return { startCol, endCol: totalCols };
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

/** Provenanced delegated execution rendered under its parent session (`PANEL §4.2`, F9). */
export type RightPanelDelegatedChild = Readonly<{
  id: string;
  label: string;
  tool: string;
  state: "pending" | "running" | "throttled" | "failed";
  origin: "mcp:h2a_run" | "cli:h2a-delegate";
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
  project?: string;
  cwd?: string;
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

export type RightPanelWorkspace = Readonly<{
  title: string;
  sessions: readonly RightPanelSession[];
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
  /** Non-interactive lines closing the session list (station dead count, S1.1). */
  footerRows?: readonly string[];
}>;

/** Status of one decision dossier: `awaiting` = the owner still has to answer. */
export type RightPanelDossierStatus = "awaiting" | "deferred" | "decided" | "unknown";

/** One decision dossier of the station "Dossiers" view (a row of `track dossiers`). */
export type RightPanelDossier = Readonly<{
  key: string;
  title: string;
  status: RightPanelDossierStatus;
  /** ISO timestamp of the last recorded change. */
  date: string;
  /** `null` when the source cannot tell. */
  openQuestions: number | null;
  /** What a click opens: a local file, a URL, or a page rendered from Track. */
  open:
    | Readonly<{ kind: "file"; path: string }>
    | Readonly<{ kind: "url"; url: string }>
    | Readonly<{ kind: "track-focus"; trackDir: string; decisionId: string; workspace: string }>;
}>;

/** The dossiers of one workspace (git project). */
export type RightPanelDossierGroup = Readonly<{
  name: string;
  awaiting: number;
  total: number;
  restrictedFiles?: number;
  unreadableJournals?: number;
  dossiers: readonly RightPanelDossier[];
}>;

/** Every dossier, by workspace. Loaded apart from the snapshot: the scan is slow. */
export type RightPanelDossiers = Readonly<{
  state: "loading" | "ready" | "unavailable";
  /** Why the list is unavailable (shown as is). */
  reason?: string | undefined;
  awaiting: number;
  total: number;
  groups: readonly RightPanelDossierGroup[];
}>;

export type RightPanelView = "sessions" | "decisions" | "track" | "dossiers";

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
  | { type: "activate-extra-row"; sessionId: string; rowId: string }
  | { type: "toggle-restorable-expander"; tab: string; expanded: boolean }
  | { type: "toggle-restorable-archive"; tab: string; expanded: boolean }
  | { type: "resize-panel"; width: number }
  | { type: "activate-restorable-row"; key: string }
  | { type: "select-decision"; index: number; decisionId?: string }
  | { type: "activate-decision"; index: number; decisionId?: string }
  | { type: "toggle-dossier-group"; group: string; expanded: boolean }
  | { type: "toggle-dossier-decided"; group: string; expanded: boolean }
  | { type: "open-dossier"; key: string }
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
 * Columns reserved on the right. Open reserves the panel width; collapsed
 * reserves the single marker column. Opening is refused (strip kept) when
 * the child would fall below the minimum usable width.
 */
export function rightPanelReservedCols(args: {
  totalCols: number;
  width: number;
  open: boolean;
}): number {
  if (!args.open) return RIGHT_PANEL_STRIP_COLS;
  if (args.totalCols - args.width < RIGHT_PANEL_MIN_CHILD_COLS) {
    return RIGHT_PANEL_STRIP_COLS;
  }
  return args.width;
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
    sessions: readonly RightPanelSession[];
    restorable?: readonly RightPanelRestorableRow[] | undefined;
    restorableHeader?: string | undefined;
  }[];
  decisions: readonly RightPanelDecision[];
  decisionsDegraded?: readonly RightPanelProjectDecisionsDegraded[];
  unattributedDelegatedDegraded?: boolean;
  restorablePlanRefused?: string | undefined;
  seenDecisionKeys?: ReadonlySet<string>;
  degraded?: boolean;
}): RightPanelSnapshot {
  const workspaces: RightPanelWorkspace[] = args.groups.map((g) => ({
    title: g.title,
    // Delegated sub-sessions stay hidden from the human list by default.
    sessions: g.sessions.filter((s) => s.delegated !== true),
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
}>;

export function routePanelMouse(
  event: SgrMouseEvent,
  geom: {
    totalCols: number;
    totalRows: number;
    childCols: number;
    open: boolean;
    statusBarActive?: boolean;
    statusBarMarker?: RightPanelBarMarkerState;
  },
  opts: { cliMouseEnabled: boolean },
): MouseRoute {
  if (event.shift) return { zone: "native-selection", forwardToCli: false };
  // When the bottom bar is active, the entire last row is reserved (PANEL:181, :385).
  const barActive = geom.statusBarActive !== false;
  if (barActive && event.y >= geom.totalRows) {
    const span = rightPanelStatusBarHitSpan(
      geom.totalCols,
      geom.statusBarMarker ?? { enabled: true, lit: false },
    );
    if (span && event.x >= span.startCol && event.x <= span.endCol) {
      return { zone: "status-marker", forwardToCli: false };
    }
    return { zone: "status-bar", forwardToCli: false };
  }
  if (event.x > geom.childCols) return { zone: "panel", forwardToCli: false };
  return { zone: "cli", forwardToCli: opts.cliMouseEnabled };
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
  const motif = row.reason === "launch" ? undefined : (row.reasonText ?? row.reason);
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
  /** Texts of the "Dossiers" view (the renderer falls back to English). */
  dossiers?: Readonly<{
    view?: string;
    summary?: (awaiting: number, total: number) => string;
    group?: (awaiting: number, total: number) => string;
    restricted?: (count: number) => string;
    unreadable?: (count: number) => string;
    decided?: (count: number) => string;
    loading?: string;
    unavailable?: (reason: string) => string;
    empty?: string;
  }>;
}>;

const DOSSIER_GLYPHS: Record<RightPanelDossierStatus, string> = {
  awaiting: "?",
  deferred: "~",
  decided: "✓",
  unknown: "·",
};

type DossierRowModel =
  | Readonly<{ id: string; kind: "group"; group: RightPanelDossierGroup; expanded: boolean }>
  | Readonly<{ id: string; kind: "dossier"; dossier: RightPanelDossier }>
  | Readonly<{ id: string; kind: "decided"; group: string; count: number; expanded: boolean }>;

/** `2026-11-27T…` → `27/11` (day first, as the owner reads dates). */
function dossierDay(iso: string): string {
  const match = /^\d{4}-(\d{2})-(\d{2})/.exec(iso);
  return match ? `${match[2]}/${match[1]}` : "--/--";
}

/** What a dossier opens, as one printable string. */
export function dossierTargetText(dossier: Pick<RightPanelDossier, "open">): string {
  if (dossier.open.kind === "file") return dossier.open.path;
  if (dossier.open.kind === "url") return dossier.open.url;
  return `track focus ${dossier.open.decisionId}`;
}

/** Dossier metadata is supplied by other repositories and printed in a terminal. */
function dossierLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ");
}

/** Wrap plain text on display columns, at most `maxLines` lines. */
function wrapPlain(text: string, width: number, maxLines: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const ch of text) {
    if (panelDisplayColumns(current + ch) > width) {
      lines.push(current);
      current = "";
      if (lines.length === maxLines) return lines;
    }
    current += ch;
  }
  if (current !== "") lines.push(current);
  return lines;
}

type TabHitSpan = Readonly<{ index: number; startCol: number; endCol: number }>;
type ResizeHitSpan = Readonly<{ delta: number; startCol: number; endCol: number }>;
type ViewHitSpan = Readonly<{ view: RightPanelView; startCol: number; endCol: number }>;
type RenderedListRow = Readonly<{
  text: string;
  hit?: RightPanelAction;
  isSelected?: boolean;
}>;

export class RightPanelController {
  readonly #stdout: PanelStdout;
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
  #resizeHitSpans: ResizeHitSpan[] = [];
  /**
   * S2: cursor in the restorable section of the tab (`undefined` = among the
   * live sessions; `-1` = on the expander; `>= 0` = on a restorable row).
   */
  #selectedRestorable: number | undefined;
  #slashPrompt: string | undefined;
  #notice: string | undefined;
  #hitRows = new Map<number, RightPanelAction>();
  #overlay: RightPanelOverlay | undefined;
  /** Selected extra row of the selected session, when the cursor is on one. */
  #selectedExtra: string | undefined;
  #tabHitSpans: TabHitSpan[] = [];
  #viewHitSpans: ViewHitSpan[] = [];
  #viewFooterRow: number | undefined;
  /** Station: offer the "Dossiers" view (every decision dossier, by workspace). */
  readonly #dossiersView: boolean;
  #dossiers: RightPanelDossiers | undefined;
  /** Cursor of the dossiers view: the id of a group, dossier or fold line. */
  #selectedDossierRow: string | undefined;
  #dossierScrollOffset = 0;
  /** Groups whose fold differs from the default (open when a dossier awaits an answer). */
  #toggledDossierGroups = new Set<string>();
  /** Groups whose decided dossiers are unfolded (folded by default). */
  #expandedDossierDecided = new Set<string>();

  constructor(opts: {
    stdout: PanelStdout;
    snapshot: RightPanelSnapshot;
    width?: number;
    /** Size the panel from the terminal width when `width` is absent. */
    autoWidth?: boolean;
    /** Width chosen by hand in an earlier run (wins over the automatic one). */
    userWidth?: number;
    resizable?: boolean;
    clickActivates?: boolean;
    groupRestorable?: boolean;
    /** Offer the "Dossiers" view in the footer (station only). */
    dossiersView?: boolean;
    labels?: RightPanelLabels;
    onOpen?: () => void;
    onSelectionChange?: () => void;
    restoreChildState?: () => string;
    isStatusBarActive?: () => boolean;
    glyphWidthOracle?: RightPanelGlyphWidthOracle;
  }) {
    this.#stdout = opts.stdout;
    this.#snapshot = opts.snapshot;
    this.#fixedWidth = opts.width ?? RIGHT_PANEL_DEFAULT_WIDTH;
    this.#autoWidth = opts.width === undefined && opts.autoWidth === true;
    this.#resizable = opts.resizable === true;
    this.#userWidth =
      opts.userWidth !== undefined ? clampRightPanelUserWidth(opts.userWidth) : undefined;
    this.#clickActivates = opts.clickActivates === true;
    this.#groupRestorable = opts.groupRestorable === true;
    this.#dossiersView = opts.dossiersView === true;
    this.#labels = opts.labels ?? {};
    this.#onOpen = opts.onOpen;
    this.#onSelectionChange = opts.onSelectionChange;
    this.#restoreChildState = opts.restoreChildState;
    this.#isStatusBarActive = opts.isStatusBarActive;
    this.#glyphWidthOracle = opts.glyphWidthOracle;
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
    return totalCols > 0 && totalRows >= RIGHT_PANEL_MIN_ROWS;
  }

  isOpen(): boolean {
    if (!this.#open) return false;
    const totalCols = this.#stdout.columns ?? 0;
    if (totalCols > 0 && totalCols - this.#width < RIGHT_PANEL_MIN_CHILD_COLS) {
      return false;
    }
    return true;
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
      const index = this.#snapshot.workspaces[tab]!.sessions.findIndex(
        (session) => session.id === sessionId,
      );
      if (index < 0) continue;
      this.activeTabIndex = tab;
      this.#selectedSession = index;
      // S2: the cursor follows the displayed live session, out of restorable.
      this.#selectedRestorable = undefined;
      this.#selectedExtra = undefined;
      this.#ensureSelectedRowVisible();
      this.paint();
      return true;
    }
    return false;
  }

  scrollOffset(): number {
    if (this.view === "sessions") return this.#sessionScrollOffset;
    if (this.view === "decisions") return this.#decisionScrollOffset;
    if (this.view === "dossiers") return this.#dossierScrollOffset;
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
    const ws = this.#snapshot.workspaces[this.activeTabIndex];
    const session = ws?.sessions[this.#selectedSession];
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
    };
  }

  setSnapshot(snapshot: RightPanelSnapshot): void {
    this.#snapshot = snapshot;
    if (this.activeTabIndex >= snapshot.workspaces.length) {
      this.activeTabIndex = 0;
    }
    this.#clampSelection();
    this.paint();
    this.#onSelectionChange?.();
  }

  /** Station: the decision dossiers of every workspace (loaded apart from the snapshot). */
  setDossiers(dossiers: RightPanelDossiers | undefined): void {
    this.#dossiers = dossiers;
    if (this.view === "dossiers") this.paint();
  }

  dossiers(): RightPanelDossiers | undefined {
    return this.#dossiers;
  }

  /** One-line message in place of the tab header, until the next key. */
  setNotice(notice: string | undefined): void {
    this.#notice = notice === undefined ? undefined : dossierLine(notice);
    this.paint();
  }

  /** S2: restorable rows of the active tab, whether or not they are shown. */
  #restorableRows(): readonly RightPanelRestorableRow[] {
    if (this.view !== "sessions") return [];
    return this.#walkableRestorable(this.#snapshot.workspaces[this.activeTabIndex]);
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
    return this.#expandedArchive.has(ws.title)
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
    if (this.view !== "sessions" || !ws || !this.#expandedRestorable.has(ws.title)) return [];
    return this.#walkableRestorable(ws);
  }

  #clampSelection(): void {
    const ws = this.#snapshot.workspaces[this.activeTabIndex];
    const sLen = ws?.sessions.length ?? 0;
    this.#selectedSession = sLen === 0 ? 0 : Math.min(this.#selectedSession, sLen - 1);
    const rLen = this.#restorableRows().length;
    if (this.#selectedRestorable !== undefined && rLen === 0) {
      this.#selectedRestorable = undefined;
    } else if (this.#selectedRestorable !== undefined && this.#selectedRestorable >= rLen) {
      this.#selectedRestorable = rLen - 1;
    }
    const dLen = this.#snapshot.decisions.length;
    this.#selectedDecision = dLen === 0 ? 0 : Math.min(this.#selectedDecision, dLen - 1);
    if (
      this.#selectedExtra !== undefined &&
      !this.#focusableExtras(this.#selectedSession).some((row) => row.id === this.#selectedExtra)
    ) {
      this.#selectedExtra = undefined;
    }
  }

  /** Activatable extra rows currently visible under a session row. */
  #focusableExtras(sessionIndex: number): RightPanelExtraRow[] {
    const session = this.#snapshot.workspaces[this.activeTabIndex]?.sessions[sessionIndex];
    return (session?.extraRows ?? []).filter(
      (row) =>
        row.activatable === true &&
        (row.whenSelected !== true || sessionIndex === this.#selectedSession),
    );
  }

  childCols(totalCols: number): number {
    const totalRows = this.#stdout.rows ?? 0;
    if (totalRows > 0 && totalRows < RIGHT_PANEL_MIN_ROWS) {
      return totalCols;
    }
    return (
      totalCols -
      rightPanelReservedCols({ totalCols, width: this.#width, open: this.#open })
    );
  }

  reservedCols(): number {
    const total = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows ?? 0;
    if (totalRows > 0 && totalRows < RIGHT_PANEL_MIN_ROWS) {
      return 0;
    }
    return rightPanelReservedCols({
      totalCols: total,
      width: this.#width,
      open: this.#open,
    });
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
    if (this.#open && totalCols > 0 && totalCols - this.#width < RIGHT_PANEL_MIN_CHILD_COLS) {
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
    this.#parser.reset();
  }

  #panelRows(totalRows: number): number {
    const barActive = this.#isStatusBarActive ? this.#isStatusBarActive() : true;
    return barActive ? Math.max(0, totalRows - 1) : totalRows;
  }

  paint(): void {
    if (!this.isPaintActive()) return;
    const totalCols = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows ?? 0;
    const childCols = this.childCols(totalCols);
    const width = Math.max(0, totalCols - childCols);
    if (width <= 0) return;
    const panelRows = this.#panelRows(totalRows);
    const lines = this.#renderLines(childCols, panelRows);
    const blank = " ".repeat(width);
    // Never use DECSC/SCOSC (ESC 7/8, CSI s/u) or ?69/DECSLRM (PANEL:182-183).
    // Reset origin/insert/SGR before painting, then restore from the child-sized headless model.
    let out = "\x1b[?6l\x1b[4l\x1b[0m";
    for (let row = 1; row <= panelRows; row += 1) {
      out += `\x1b[${row};${childCols + 1}H${lines[row - 1] ?? blank}\x1b[0m`;
    }
    out += this.#restoreChildState?.() ?? "";
    this.#stdout.write(out);
  }

  #buildTabHeaderAndSpans(childCols: number, width: number): {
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
        const startCol = childCols + 1 + colOffset;
        const endCol = childCols + Math.min(width, colOffset + labelCols);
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

  #buildViewFooterAndSpans(childCols: number, width: number): {
    footerLine: string;
    spans: ViewHitSpan[];
  } {
    const entries: Array<{ view: RightPanelView; token: string }> = [
      { view: "sessions", token: "/s" },
      { view: "decisions", token: "/d" },
      { view: "track", token: "/t" },
    ];
    // Station: the dossiers view is named in full — it is opened by a click.
    if (this.#dossiersView) {
      entries.push({ view: "dossiers", token: this.#labels.dossiers?.view ?? "Dossiers" });
    }
    const spans: ViewHitSpan[] = [];
    const parts: string[] = [];
    let colOffset = 0;
    for (let i = 0; i < entries.length; i += 1) {
      if (i > 0) colOffset += 1;
      const entry = entries[i]!;
      const label = entry.view === this.view ? `[${entry.token}]` : entry.token;
      const labelCols = panelDisplayColumns(label);
      if (colOffset < width && labelCols > 0) {
        const startCol = childCols + 1 + colOffset;
        const endCol = childCols + Math.min(width, colOffset + labelCols);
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
      const firstCol = childCols + 1 + panelDisplayColumns(views) + pad;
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

  #buildListRows(width: number): RenderedListRow[] {
    const rows: RenderedListRow[] = [];
    if (this.view === "sessions") {
      const ws = this.#snapshot.workspaces[this.activeTabIndex];
      const sessions = ws?.sessions ?? [];
      // S2: the cursor is either among the live sessions or in the restorable
      // section, never both.
      const inRestorable = this.#selectedRestorable !== undefined;
      let sawSessionDelegDegraded = false;
      sessions.forEach((s, index) => {
        const g = resolveStatusGlyph(s.status, this.#glyphWidthOracle);
        const star = g.attention ? "*" : " ";
        const badges = formatSessionBadges(s);
        const rawLabel =
          s.status === "unknown"
            ? `${s.label} unknown${badges}`
            : `${s.label}${badges}`;
        const isSelected = index === this.#selectedSession && !inRestorable;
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
          const expLabel =
            children.length > 0 && s.delegatedDegraded
              ? `  ${arrow} ${children.length} delegated · deleg ?`
              : children.length > 0
                ? `  ${arrow} ${children.length} delegated`
                : `  ${arrow} deleg ?`;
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
              rows.push({
                text: truncate(`    · ${child.label} (${child.tool} · ${child.state})`, width),
              });
            }
            if (s.delegatedDegraded) {
              rows.push({
                text: truncate("    · deleg ? (provenance missing)", width),
              });
            }
          }
        }
      });

      // S2: one restorable expander per tab, uncapped, one motif a row.
      const restorable = ws?.restorable ?? [];
      if (restorable.length > 0 && ws) {
        const title = ws.title;
        const expanded = this.#expandedRestorable.has(title);
        const arrow = expanded ? "▾" : "▸";
        const expanderSelected = this.#selectedRestorable === -1;
        const header = ws.restorableHeader ?? `${restorable.length} restorable`;
        rows.push({
          text: expanderSelected
            ? `\x1b[7m${truncate(`  ${arrow} ${header}`, width)}\x1b[0m`
            : truncate(`  ${arrow} ${header}`, width),
          hit: { type: "toggle-restorable-expander", tab: title, expanded: !expanded },
          isSelected: expanderSelected,
        });
        if (expanded) {
          const grouped = this.#groupRestorable ? groupRestorableRows(restorable) : undefined;
          const pushRow = (row: RightPanelRestorableRow, rowIndex: number, indent: string): void => {
            const rowSelected = this.#selectedRestorable === rowIndex;
            const body = truncate(`${indent}· ${row.label} (${restorableRowDetail(row)})`, width);
            rows.push({
              text: rowSelected ? `\x1b[7m${body}\x1b[0m` : body,
              ...(row.relaunch !== undefined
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
              const archiveOpen = this.#expandedArchive.has(title);
              const archiveArrow = archiveOpen ? "▾" : "▸";
              const archiveText =
                this.#labels.archivedHeader?.(grouped.archivedCount, grouped.archivedGroups.length) ??
                `${grouped.archivedCount} without a relaunch gesture`;
              rows.push({
                text: truncate(`    ${archiveArrow} ${archiveText}`, width),
                hit: { type: "toggle-restorable-archive", tab: title, expanded: !archiveOpen },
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

      if (this.#snapshot.unattributedDelegatedDegraded && !sawSessionDelegDegraded) {
        const expanded = this.#expandedDelegatedSessions.has("__unattributed__");
        const arrow = expanded ? "▾" : "▸";
        rows.push({
          text: truncate(`  ${arrow} deleg ?`, width),
          hit: {
            type: "toggle-delegated-expander",
            sessionId: "__unattributed__",
            expanded: !expanded,
          },
        });
        if (expanded) {
          rows.push({
            text: truncate("    · unattributed delegation", width),
          });
        }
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

    if (this.view === "dossiers") return this.#buildDossierRows(width);

    rows.push({ text: truncate("track: not in L0", width) });
    return rows;
  }

  #getCurrentScrollOffset(): number {
    if (this.view === "sessions") return this.#sessionScrollOffset;
    if (this.view === "decisions") return this.#decisionScrollOffset;
    if (this.view === "dossiers") return this.#dossierScrollOffset;
    return 0;
  }

  #setCurrentScrollOffset(next: number): void {
    if (this.view === "sessions") this.#sessionScrollOffset = next;
    else if (this.view === "decisions") this.#decisionScrollOffset = next;
    else if (this.view === "dossiers") this.#dossierScrollOffset = next;
  }

  /** Rows of the dossiers view the cursor can stand on, in painted order. */
  #dossierModel(): DossierRowModel[] {
    const rows: DossierRowModel[] = [];
    for (const group of this.#dossiers?.groups ?? []) {
      const expanded = (group.awaiting > 0) !== this.#toggledDossierGroups.has(group.name);
      rows.push({ id: `g:${group.name}`, kind: "group", group, expanded });
      if (!expanded) continue;
      const decided = group.dossiers.filter((dossier) => dossier.status === "decided");
      for (const dossier of group.dossiers) {
        if (dossier.status !== "decided") rows.push({ id: `d:${dossier.key}`, kind: "dossier", dossier });
      }
      if (decided.length === 0) continue;
      const unfolded = this.#expandedDossierDecided.has(group.name);
      rows.push({ id: `x:${group.name}`, kind: "decided", group: group.name, count: decided.length, expanded: unfolded });
      if (unfolded) for (const dossier of decided) rows.push({ id: `d:${dossier.key}`, kind: "dossier", dossier });
    }
    return rows;
  }

  #selectedDossierModel(): DossierRowModel | undefined {
    const rows = this.#dossierModel();
    return rows.find((row) => row.id === this.#selectedDossierRow) ?? rows[0];
  }

  #toggleDossierRow(row: DossierRowModel): { dirty: boolean; selectionChanged?: boolean; actions: RightPanelAction[] } {
    this.#selectedDossierRow = row.id;
    if (row.kind === "group") {
      if (this.#toggledDossierGroups.has(row.group.name)) this.#toggledDossierGroups.delete(row.group.name);
      else this.#toggledDossierGroups.add(row.group.name);
      return {
        dirty: true,
        actions: [{ type: "toggle-dossier-group", group: row.group.name, expanded: !row.expanded }],
      };
    }
    if (row.kind === "decided") {
      if (row.expanded) this.#expandedDossierDecided.delete(row.group);
      else this.#expandedDossierDecided.add(row.group);
      return {
        dirty: true,
        actions: [{ type: "toggle-dossier-decided", group: row.group, expanded: !row.expanded }],
      };
    }
    return { dirty: true, actions: [{ type: "open-dossier", key: row.dossier.key }] };
  }

  #buildDossierRows(width: number): RenderedListRow[] {
    const labels = this.#labels.dossiers ?? {};
    const data = this.#dossiers;
    const rows: RenderedListRow[] = [];
    if (data === undefined || data.state === "loading") {
      rows.push({ text: truncate(labels.loading ?? "Dossiers: reading…", width) });
      if (data === undefined || data.groups.length === 0) return rows;
    } else if (data.state === "unavailable") {
      const reason = data.reason ?? "unknown";
      rows.push({ text: truncate(labels.unavailable?.(reason) ?? `Dossiers: unavailable (${reason})`, width) });
      if (data.groups.length === 0) return rows;
    }
    if (data.groups.length === 0) {
      rows.push({ text: truncate(labels.empty ?? "(no decision dossier)", width) });
      return rows;
    }
    rows.push({
      text: truncate(
        labels.summary?.(data.awaiting, data.total) ?? `${data.awaiting} awaiting / ${data.total} dossiers`,
        width,
      ),
    });
    const selected = this.#selectedDossierModel()?.id;
    for (const row of this.#dossierModel()) {
      const isSelected = row.id === selected;
      const paint = (body: string): string => (isSelected ? `\x1b[7m${body}\x1b[0m` : body);
      if (row.kind === "group") {
        const count = labels.group?.(row.group.awaiting, row.group.total) ?? `${row.group.awaiting} awaiting / ${row.group.total}`;
        const hit = { type: "toggle-dossier-group", group: row.group.name, expanded: !row.expanded } as const;
        rows.push({
          text: paint(truncate(`${row.expanded ? "▾" : "▸"} ${dossierLine(row.group.name)} · ${count}`, width)),
          hit,
          isSelected,
        });
        if (row.expanded || row.group.total === 0) {
          if (row.group.restrictedFiles) {
            const value = row.group.restrictedFiles;
            rows.push({ text: truncate(`  ${labels.restricted?.(value) ?? `Restricted files · ${value}`}`, width), hit });
          }
          if (row.group.unreadableJournals) {
            const value = row.group.unreadableJournals;
            rows.push({ text: truncate(`  ${labels.unreadable?.(value) ?? `Unreadable journals · ${value}`}`, width), hit });
          }
        }
        continue;
      }
      if (row.kind === "decided") {
        const label = labels.decided?.(row.count) ?? `${row.count} decided`;
        rows.push({
          text: paint(truncate(`  ${row.expanded ? "▾" : "▸"} ${label}`, width)),
          hit: { type: "toggle-dossier-decided", group: row.group, expanded: !row.expanded },
          isSelected,
        });
        continue;
      }
      const { dossier } = row;
      const questions = dossier.openQuestions === null ? "" : ` ${dossier.openQuestions}q`;
      const head = `  ${DOSSIER_GLYPHS[dossier.status]} ${dossierDay(dossier.date)}${questions} `;
      const hit: RightPanelAction = { type: "open-dossier", key: dossier.key };
      const title = dossierLine(dossier.title);
      rows.push({ text: paint(truncate(`${head}${title}`, width)), hit, isSelected });
      if (!isSelected) continue;
      // The selected dossier says its whole title and what a click opens.
      const inner = Math.max(1, width - 4);
      if (panelDisplayColumns(`${head}${title}`) > width) {
        for (const line of wrapPlain(title, inner, 3)) {
          rows.push({ text: `\x1b[2m${truncate(`    ${line}`, width)}\x1b[0m`, hit });
        }
      }
      rows.push({ text: `\x1b[2m${truncate(`    → ${dossierLine(dossierTargetText(dossier))}`, width)}\x1b[0m`, hit });
    }
    return rows;
  }

  #renderLines(childCols: number, panelRows: number): string[] {
    const width = Math.max(0, (this.#stdout.columns ?? 0) - childCols);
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

    const { headerLine, spans: tabSpans } = this.#buildTabHeaderAndSpans(childCols, width);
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
        const { footerLine, spans: viewSpans } = this.#buildViewFooterAndSpans(childCols, width);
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
      const { footerLine, spans: viewSpans } = this.#buildViewFooterAndSpans(childCols, width);
      this.#viewHitSpans = viewSpans;
      this.#viewFooterRow = panelRows;
      lines.push(footerLine);
    }
    return lines;
  }

  #ensureSelectedRowVisible(): void {
    const totalCols = this.#stdout.columns ?? 0;
    const childCols = this.childCols(totalCols);
    const width = Math.max(1, totalCols - childCols);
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
    const events = this.#parser.flushPending({
      panelFocus: this.hasPanelFocus(),
      bracketedPasteEnabled: opts.bracketedPasteEnabled === true,
      kittyKeyboardEnabled: opts.kittyKeyboardEnabled === true,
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
        if (next === "/o" && this.#dossiersView) {
          this.#slashPrompt = undefined;
          this.#notice = undefined;
          this.view = "dossiers";
          return {
            dirty: true,
            selectionChanged: true,
            actions: [{ type: "select-view", view: "dossiers" }],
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
        if (this.view === "dossiers") {
          const row = this.#selectedDossierModel();
          return row && row.kind !== "dossier" ? this.#toggleDossierRow(row) : { dirty: false, actions: [] };
        }
        if (this.#selectedRestorable !== undefined) return this.#toggleRestorableExpander("toggle");
        return this.#toggleSelectedDelegatedExpander("toggle");
      }
      if (event.char >= "1" && event.char <= "9" && this.view === "sessions") {
        // r2 §2.3: digits activate the n-th session row of the tab.
        const index = Number(event.char) - 1;
        const target = this.#snapshot.workspaces[this.activeTabIndex]?.sessions[index];
        if (!target) return { dirty: false, actions: [] };
        this.#selectedSession = index;
        this.#selectedRestorable = undefined;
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
        this.#selectedExtra = undefined;
        this.#sessionScrollOffset = 0;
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
      if (this.view === "dossiers") {
        const row = this.#selectedDossierModel();
        if (!row || row.kind === "dossier") return { dirty: false, actions: [] };
        const wantExpanded = event.direction === "right";
        return row.expanded === wantExpanded ? { dirty: false, actions: [] } : this.#toggleDossierRow(row);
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
    const ws = this.#snapshot.workspaces[this.activeTabIndex];
    const target = ws?.sessions[this.#selectedSession];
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
    if (!ws || (ws.restorable ?? []).length === 0) return { dirty: false, actions: [] };
    const currently = this.#expandedRestorable.has(ws.title);
    const next = mode === "toggle" ? !currently : mode === "expand";
    if (next === currently) return { dirty: false, actions: [] };
    if (next) this.#expandedRestorable.add(ws.title);
    else this.#expandedRestorable.delete(ws.title);
    return {
      dirty: true,
      actions: [{ type: "toggle-restorable-expander", tab: ws.title, expanded: next }],
    };
  }

  /** Resize by hand; the action lets the owner of the terminal follow. */
  #resizeBy(delta: number): { dirty: boolean; actions: RightPanelAction[] } {
    const totalCols = this.#stdout.columns ?? 0;
    const before = this.childCols(totalCols);
    const next = this.adjustWidth(delta);
    if (next === undefined) return { dirty: false, actions: [] };
    const after = this.childCols(totalCols);
    if (after > before && this.isPaintActive()) {
      // Narrowed: blank the columns handed back to the session, so no panel
      // text lingers there until the session repaints at its new width.
      const blank = " ".repeat(after - before);
      const panelRows = this.#panelRows(this.#stdout.rows ?? 0);
      let out = "\x1b[?6l\x1b[4l\x1b[0m";
      for (let row = 1; row <= panelRows; row += 1) out += `\x1b[${row};${before + 1}H${blank}`;
      this.#stdout.write(out);
    }
    return { dirty: true, actions: [{ type: "resize-panel", width: next }] };
  }

  /** Fold or unfold the gesture-less scans of the active tab. */
  #toggleRestorableArchive(): { dirty: boolean; actions: RightPanelAction[] } {
    const ws = this.#snapshot.workspaces[this.activeTabIndex];
    if (!ws || groupRestorableRows(ws.restorable ?? []).archivedCount === 0) {
      return { dirty: false, actions: [] };
    }
    const expanded = !this.#expandedArchive.has(ws.title);
    if (expanded) {
      this.#expandedArchive.add(ws.title);
      // Unfolding the scans also opens the section that holds them.
      this.#expandedRestorable.add(ws.title);
    } else {
      this.#expandedArchive.delete(ws.title);
    }
    this.#clampSelection();
    return {
      dirty: true,
      actions: [{ type: "toggle-restorable-archive", tab: ws.title, expanded }],
    };
  }

  #moveSelection(delta: -1 | 1): {
    dirty: boolean;
    selectionChanged?: boolean;
    actions: RightPanelAction[];
  } {
    this.#notice = undefined;
    if (this.view === "sessions") {
      // S2: the restorable section is walked after the last live session.
      if (this.#selectedRestorable !== undefined) {
        const rows = this.#activeRestorable();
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
      const ws = this.#snapshot.workspaces[this.activeTabIndex];
      const sessions = ws?.sessions ?? [];
      if (sessions.length === 0) {
        // A restorable-only tab: the cursor starts in its section.
        if (delta === 1 && this.#restorableRows().length > 0) {
          this.#selectedRestorable = -1;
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
      // S2: past the last extra of the last session lies the restorable section.
      if (
        delta === 1 &&
        next === sessions.length - 1 &&
        next === this.#selectedSession &&
        extraIndex >= extras.length - 1 &&
        this.#restorableRows().length > 0
      ) {
        this.#selectedExtra = undefined;
        this.#selectedRestorable = -1;
        this.#ensureSelectedRowVisible();
        return { dirty: true, selectionChanged: true, actions: [] };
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
    if (this.view === "dossiers") {
      const rows = this.#dossierModel();
      if (rows.length === 0) return { dirty: false, actions: [] };
      const current = Math.max(0, rows.findIndex((row) => row.id === this.#selectedDossierRow));
      const next = Math.max(0, Math.min(rows.length - 1, current + delta));
      this.#selectedDossierRow = rows[next]!.id;
      this.#ensureSelectedRowVisible();
      return { dirty: true, actions: [] };
    }
    return { dirty: false, actions: [] };
  }

  #activateSelected(): { dirty: boolean; actions: RightPanelAction[] } {
    if (this.view === "sessions") {
      // S2: Enter in the restorable section toggles the expander or offers
      // the gesture of a relaunchable row; other rows offer nothing. The
      // expander itself stays toggleable while collapsed.
      if (this.#selectedRestorable !== undefined) {
        if (this.#selectedRestorable === -1) {
          return this.#toggleRestorableExpander("toggle");
        }
        const ws = this.#snapshot.workspaces[this.activeTabIndex];
        const rows = this.#activeRestorable();
        if (!ws || rows.length === 0) return { dirty: false, actions: [] };
        const row = rows[this.#selectedRestorable];
        if (!row || row.relaunch === undefined) return { dirty: false, actions: [] };
        return { dirty: true, actions: [{ type: "activate-restorable-row", key: row.key }] };
      }
      const ws = this.#snapshot.workspaces[this.activeTabIndex];
      const target = ws?.sessions[this.#selectedSession];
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
    if (this.view === "dossiers") {
      const row = this.#selectedDossierModel();
      return row ? this.#toggleDossierRow(row) : { dirty: false, actions: [] };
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
    const route = routePanelMouse(
      event,
      {
        totalCols,
        totalRows,
        childCols: this.childCols(totalCols),
        open: this.isOpen(),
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
        this.#selectedExtra = undefined;
        this.#sessionScrollOffset = 0;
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
          return { dirty: true, actions: [hit] };
        }
        if (hit.type === "toggle-restorable-expander") {
          if (hit.expanded) this.#expandedRestorable.add(hit.tab);
          else this.#expandedRestorable.delete(hit.tab);
          const ws = this.#snapshot.workspaces[this.activeTabIndex];
          this.#selectedRestorable = ws && ws.title === hit.tab ? -1 : this.#selectedRestorable;
          this.#selectedExtra = undefined;
          return { dirty: true, selectionChanged: true, actions: [hit] };
        }
        if (hit.type === "toggle-restorable-archive") {
          if (hit.expanded) this.#expandedArchive.add(hit.tab);
          else this.#expandedArchive.delete(hit.tab);
          this.#clampSelection();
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
        if (
          hit.type === "toggle-dossier-group" ||
          hit.type === "toggle-dossier-decided" ||
          hit.type === "open-dossier"
        ) {
          const id =
            hit.type === "open-dossier"
              ? `d:${hit.key}`
              : `${hit.type === "toggle-dossier-group" ? "g" : "x"}:${hit.group}`;
          const row = this.#dossierModel().find((candidate) => candidate.id === id);
          if (!row) return { dirty: false, actions: [] };
          // A fold line toggles at once. A dossier opens on the first click in
          // the station, on the second one elsewhere (first click selects).
          const alreadySelected = this.#selectedDossierRow === id;
          if (row.kind === "dossier" && !alreadySelected && !this.#clickActivates) {
            this.#selectedDossierRow = id;
            return { dirty: true, actions: [] };
          }
          return this.#toggleDossierRow(row);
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
      const encoded = transcodeSgrMouseForChild(
        event,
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
            button: event.button,
            x: event.x,
            y: event.y,
            release: event.release,
            wheel: event.wheel,
            motion: (event.button & 32) !== 0,
            mode: effectiveMode,
            encoding: effectiveEncoding,
          },
        };
      }
    }
    return { dirty: focusCleared, selectionChanged: focusCleared, actions: [] };
  }
}

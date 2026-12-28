/**
 * Station (panel lot S1): one terminal, every live native session.
 *
 * The PTYs stay in the native hosts. The station is an attach that follows one
 * session at a time under a single ACTIVE controller lease and switches the
 * main view between sessions from the right panel:
 *
 *   t0 freeze input ─► t1 read B ─► t2 hold B ─► t3 leave A ─► t4 neutral
 *   terminal ─► t5 paint B (filtered replay) ─► t6 sentinel, open input
 *
 * A refused switch leaves the station on A, untouched. Losing the lease or the
 * session ends the VIEW, never the station: it shows a card and stays usable.
 * Only the detach byte, the end of stdin and a termination signal close it.
 *
 * On a host that announces the composer broker (`composerBrokerVersion: 1` in
 * the ping, INJ L2), a session that is left is released: the host protects its
 * composer. On an older host the lease is kept as a local compatibility guard
 * that is never written to nor resized. The manual pin, the broker and the
 * draft vault live in the host; the station only calls them.
 *
 * Explicit Stop delegates the fenced PTY effect to the runtime.
 * Every relaunch goes through the `execH2a` effect port of its runtime
 * (`nt/op.ts`), one call at a time, as detached `h2a` tokens.
 */
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { NativeTerminalRequestTimeoutError } from "./client.js";
import { openSessionChat, type SessionChatPane } from "./session-chat-pane.js";
import type { NativeTerminalClient } from "./client.js";
import {
  collectNativeInventory,
  resolveNativeOwner,
  type NativeInventory,
  type NativeInventoryClient,
} from "./fleet.js";
import type {
  NativeTerminalControllerLease,
  NativeTerminalHistoryPage,
  NativeTerminalScreenSnapshot,
  NativeTerminalSessionState,
} from "./host.js";
import {
  activeRows,
  frameFromRetained,
  retainedText,
  type ScreenFrame,
} from "@sentropic/cluster-mesh/workstation/terminal";
import { loadHeadlessTerminal } from "./headless-terminal.js";
import {
  HISTORY_WHEEL_LINES,
  LocalHistoryRender,
  historyViewportFrame,
  lastTextLines,
  launchCardFrame,
  opensHistoryViewport,
  readHistoryViewportInput,
} from "./history-viewport.js";
import {
  NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS,
  NativeTerminalRemoteError,
  type NativeTerminalPing,
  type NativePaneStopFence,
} from "./protocol.js";
import { isOuterColInChild } from "./panel-geometry.js";
import type { PanelInputEvent } from "./panel-input.js";
import {
  RightPanelController,
  buildRightPanelSnapshot,
  explicitRightPanelWidth,
  groupRestorableRows,
  isPersistentPortfolioWorkspace,
  panelDisplayColumns,
  routePanelMouse,
  workspaceKeyOf,
  type PanelGeometry,
  type PanelSide,
  type RightPanelBarMarkerState,
  type RightPanelDelegatedChild,
  type RightPanelDraftCapabilityState,
  type RightPanelDraftRecoveryState,
  type RightPanelExtraRow,
  type RightPanelForwardedMouse,
  type RightPanelHandleResult,
  type RightPanelOverlay,
  type RightPanelPinnedRow,
  type RightPanelRestorableRow,
  type RightPanelSession,
  type RightPanelSnapshot,
  type RightPanelWorkspace,
  type RightPanelWorkspaceHydrationState,
} from "./right-panel.js";
import { projectForCwd, resumeArgvVerified, titleMatches } from "../restore-plan.js";
import {
  checkOwnerStopUnderLock,
  isConversationStoppedByOwner,
  isManagedLocalKind,
  loadRegistry,
  resolveRegistryPath,
  type RegistryEntry,
} from "../registry.js";
import { refreshPendingMuseConvIds } from "../pane-session.js";
import {
  AMBIGUOUS_PIN_REASON,
  O2_PENDING_REASON,
  P0_SUPERVISOR_SUSPENDED_REASON,
  atomicClaimL5,
  deferLegacyTmuxSessions,
  recoveryAllowedForOriginalDelegator,
  releaseClaimL5,
  type L5ClaimKey,
} from "../portfolio-l5.js";
import { localSessionName, parseManagedSessionName, slugify } from "../tmux.js";
import { stopNativePaneSession } from "../native-host.js";
import {
  collectActiveWriters,
  extractResumedConvIdFromArgv,
  type ExternalActiveWriter,
} from "./active-writers.js";
import {
  PartitionedSnapshotCache,
  RightPanelSnapshotRefresher,
  SYNTHETIC_INACTIFS_GROUP_KEY,
  TrackJournalCache,
  TranscriptScanCache,
  buildLiveRightPanelSnapshot,
  buildManagerRoleMaps,
  projectWorkspaceAssignments,
  resolveLocalSnapshotPartition,
  resolvePanelLayout,
  resolvePinnedRowsForGroup,
  safePinnedRunSlug,
  type BuildLiveRightPanelSnapshotOptions,
} from "./right-panel-snapshot.js";
import {
  ATTACH_PENDING_INPUT_MAX_BYTES,
  createSessionView,
  isDefinitiveNativeTerminalAbsence,
  isStateRequestTimeout,
  sameSessionIdentity,
  sessionExitCrashEntry,
  type NativeSessionView,
  type NativeTerminalAttachClient,
  type SessionViewControllerLoss,
  type SessionViewStatusBar,
} from "./session-view.js";
import {
  EMPTY_STATION_STATE,
  matchesRememberedGroup,
  readStationState,
  rememberedSessionForGroup,
  withActiveTab,
  withBottomPercent,
  withCompatGuard,
  withDisplayedSession,
  withPanelWidth,
  withoutCompatGuard,
  writeStationState,
  type StationState,
} from "./station-state.js";
import { CliQuestionWatcher } from "@sentropic/cluster-mesh/workstation/terminal";
import {
  PROVENANCE_INDETERMINATE_LABEL,
  SubagentRegistryProjector,
  checkSubagentRevocationFresh,
  registryRowFromAnotherBoot,
  resolvePanelH2aRoot,
} from "./subagent-projection.js";
import { readMcpAttestationsFromStore } from "../status-projection.js";
import {
  DraftRecoveryView,
  draftExportBytes,
  type DraftRecoveryAction,
  type DraftRecoveryLabels,
  type DraftRecoveryRecord,
  type DraftSubmissionOutcome,
} from "./draft-recovery-view.js";
import { H2A_OUTER_MOUSE_ENABLE, H2A_OUTER_MOUSE_RESET } from "@sentropic/cluster-mesh/workstation/terminal";
import {
  isOnlyFocusReports,
  osc52CopySequence,
  type SessionPoint,
  type SessionSelection,
} from "./session-selection.js";
import { TerminalUndoRegistry } from "./attach-recovery.js";
import { isUnmanagedSessionId } from "./unmanaged-sessions.js";
import { UnmanagedTranscript, type TranscriptTarget } from "./unmanaged-transcript.js";
import { UnmanagedTranscriptView } from "./unmanaged-transcript-view.js";
import { decisionTargetOf, runDecisionAction, type DecisionRunV1 } from "../pane-core/decisions.js";
import {
  createBoundedSttySpawn,
  enterRawOutputTty,
  installTtySuspendHandlers,
  restoreTtyState,
  type TtyState,
  type TtyStdout,
} from "../terminal-reset.js";
import { appendCrashLog, type CrashLogEntry } from "../crash-log.js";
import {
  isLayoutGroupOpen,
  isRealLayoutGroupKey,
  isUnsupportedLayoutGroupVersion,
  isValidUlid,
  layoutGroupKey,
  matchLayoutGroupsByQuery,
  normalizeLayoutConfig,
  readRemoteConfig,
  resolveConfigPath,
  resolvePanelSide,
  type RemoteCliConfig,
  type SetLayoutGroupOpenResult,
} from "../config.js";
import { tryAcquireFileLock, releaseFileLock } from "../file-lock.js";
import { writePortfolioOpen } from "./portfolio-open-writer.js";
import { humanOutputText, resolveHumanOutputLocale } from "../human-output.js";

const ESC = "\x1b";
const DETACH_BYTE = 0x1c;

/** t6 — station status request and its reply (r2 annex D). */
export const STATION_SENTINEL_QUERY = `${ESC}[5n`;
export const STATION_SENTINEL_REPLY = `${ESC}[0n`;
export const STATION_SENTINEL_TIMEOUT_MS = 150;
/** t3 — longest wait for a human write still in flight to the session left. */
export const STATION_SWITCH_INPUT_WAIT_MS = 250;
/** t2 — single retry when the holder is a lease without terminal identity. */
export const STATION_UNKNOWN_TTY_RETRY_MS = 250;

/** Soft reset, never a full one (`ESC c` would drop the h2a-owned mouse). */
export const STATION_SOFT_RESET = `${ESC}[!p`;
/** Explicit neutral base: what DECSTR leaves terminal-dependent or untracked. */
export const STATION_NEUTRAL_BASE =
  `${ESC}[?7h${ESC}[?25h${ESC}[?6l${ESC}[4l${ESC}[0m${ESC}[0 q${ESC}(B\x0f`;
/** Q9: the terminal scrollback is cleared at a switch and rebuilt by the replay. */
export const STATION_CLEAR = `${ESC}[2J${ESC}[3J${ESC}[H`;
/** inc5-5: closing the station leaves a clean screen, scrollback kept. */
export const STATION_CLOSE_CLEAR = `${ESC}[0m${ESC}[r${ESC}[H${ESC}[2J`;
/** t4, in the fixed order of r2 annex D (the h2a mouse is re-applied by the view). */
export const STATION_NEUTRAL_SEQUENCE = `${STATION_SOFT_RESET}${STATION_NEUTRAL_BASE}${STATION_CLEAR}`;
/**
 * Pane display (subject 2): t4 no longer erases anything. The screen of B is
 * painted over A in place, every row overwritten: no black screen, no line
 * that scrolls, nothing added to the outer scrollback.
 */
export const STATION_SWITCH_SEQUENCE = `${STATION_SOFT_RESET}${STATION_NEUTRAL_BASE}`;
/**
 * Pane display (subject 3, owner): a starting CLI is shown on its launch card
 * until it settles, and live after 5 s at the latest.
 */
export const STATION_LAUNCH_LIVE_AFTER_MS = 5_000;
/** A starting CLI is settled once it printed nothing for this long. */
export const STATION_LAUNCH_SETTLE_MS = 400;
/** The launch card is repainted at most at 4 Hz. */
const LAUNCH_CARD_REPAINT_MS = 250;
/** Settling is checked this often while the card is up. */
const LAUNCH_POLL_MS = 50;
/** Lines of the launch card preview. */
const LAUNCH_PREVIEW_LINES = 5;
/** Last frames kept for the provisional image of a switch. */
const PROVISIONAL_FRAMES_MAX = 64;
/** Motion reporting of the outer terminal follows the displayed session only. */
const STATION_MOTION_OFF = `${ESC}[?1003l${ESC}[?1002l`;
const STATION_TITLE_PUSH = `${ESC}[22;0t`;
const STATION_TITLE_POP = `${ESC}[23;0t`;
const FOCUS_IN = `${ESC}[I`;
const FOCUS_OUT = `${ESC}[O`;
const SENTINEL_REPLY_BYTES = Buffer.from(STATION_SENTINEL_REPLY, "latin1");
const LATE_TAIL_FLUSH_MS = 25;
const PANEL_ESCAPE_FLUSH_MS = 25;
/** Pause before the one early read that follows a keystroke (#796). */
const ECHO_POLL_MS = 10;
const IDLE_POLL_MIN_MS = 100;
const IDLE_POLL_MAX_MS = 500;
const ACTIVE_POLL_MS = 100;
const STATE_POLL_MS = 1_000;
const STATE_POLL_MAX_MS = 16_000;
const RECONNECT_MIN_MS = 100;
const RECONNECT_MAX_MS = 2_000;
/**
 * An absence proof takes the host publication lock. A long-lived station
 * refreshes its inventory every second: it re-proves an absent endpoint at
 * most this often, so it can never get in the way of a host being launched.
 */

// ---------------------------------------------------------------------------
// Host surface
// ---------------------------------------------------------------------------

/** Ping of a host; `composerBrokerVersion` is published by INJ L2 hosts only. */
export type StationHostPing = NativeTerminalPing & {
  readonly composerBrokerVersion?: unknown;
};

export type StationDraftRef = Readonly<{
  sessionId: string;
  applicationIncarnation: string;
  requestId: string;
}>;

export type StationDraftOutcome =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; reason: string }>;

/** What the host reports about automatic messages and kept drafts of a session. */
export type StationSessionDraftStatus = Readonly<{
  /** Refusal of an automatic deposit still visible on this line (machine code). */
  refusal?: string;
  /** Outcome of the last automatic message. */
  submission?: DraftSubmissionOutcome;
  /** Human sequences closed as `dropped-on-app-exit`. */
  droppedOnAppExit?: number;
  /** Kept drafts, without their content. */
  drafts?: readonly DraftRecoveryRecord[];
}>;

/**
 * Station-side port over the INJ host surface (r4 §3.2 and §3.6). The broker,
 * the vault and the pin belong to the host: no host before INJ L2 implements
 * any of this, and the station then reports `refused-no-capability`. Only
 * `set-manual-pin` has a name fixed by the specification; the other
 * operations are bound to the real host operations when INJ L2 lands.
 */
export type StationInjPort = {
  setManualPin(request: {
    sessionId: string;
    incarnation: string;
    manualPin: boolean;
  }): Promise<unknown>;
  draftStatus(
    sessionIds: readonly string[],
  ): Promise<Readonly<Record<string, StationSessionDraftStatus>>>;
  readDraft(ref: StationDraftRef): Promise<Uint8Array | undefined>;
  replaceDraft(ref: StationDraftRef): Promise<StationDraftOutcome>;
  deleteDraft(ref: StationDraftRef): Promise<StationDraftOutcome>;
};

/** One client per owner host: the attach surface, the inventory, the INJ port. */
export type StationHostClient = NativeTerminalAttachClient & {
  ping(): Promise<StationHostPing>;
  list(): Promise<ReadonlyArray<NativeTerminalSessionState>>;
  /** Pane display: current screen of a session (hosts with `screenSnapshot`). */
  snapshot?(
    id: string,
    timeoutMs?: number,
  ): Promise<NativeTerminalScreenSnapshot & { readonly state?: NativeTerminalSessionState }>;
  /** Pane display: a page of the history above the screen. */
  readHistory?(
    id: string,
    options: { beforeLine?: number; count: number; atSeq?: number },
    timeoutMs?: number,
  ): Promise<NativeTerminalHistoryPage>;
} & Partial<StationInjPort> & Partial<Pick<NativeTerminalClient, "stopPaneIfCurrent" | "stopIfIncarnation">>;

function hasPaneStopPort(client: StationHostClient | undefined):
  client is StationHostClient & Pick<NativeTerminalClient, "stopPaneIfCurrent" | "stopIfIncarnation"> {
  return typeof client?.stopPaneIfCurrent === "function" && typeof client.stopIfIncarnation === "function";
}

function paneStopFence(state: NativeTerminalSessionState): NativePaneStopFence | undefined {
  const { id, generation, incarnation, controllerEpoch, foregroundRevision } = state;
  const knownForeground = state.applicationFacet === "cli" ||
    (state.applicationFacet === "shell" && (state.foregroundProcessGroup ?? 0) > 0);
  if (state.status !== "running" || !knownForeground || !parseManagedSessionName(id) ||
    controllerEpoch === undefined || foregroundRevision === undefined) {
    return undefined;
  }
  return { id, generation, incarnation, controllerEpoch, foregroundRevision };
}

function livePaneStopRow(snapshot: RightPanelSnapshot | undefined, id: string): RightPanelSession | undefined {
  if (snapshot?.cached === true) {
    return undefined;
  }
  return snapshot?.workspaces
    .filter((workspace) => workspace.cached !== true && workspace.loaded !== false && !workspace.readOnlyReason)
    .flatMap((workspace) => workspace.sessions)
    .find((row) => row.id === id && !row.unmanaged && row.readOnlyConversation === undefined && !row.stoppedByOwner);
}

/** The real client is a station host client (compile-time proof). */
const _realClientFits: (client: NativeTerminalClient) => StationHostClient = (client) => client;
void _realClientFits;

export type StationStatusBar = SessionViewStatusBar & {
  setRightPanel(
    panel:
      | {
          childCols(totalCols: number): number;
          geometry?(totalCols?: number, totalRows?: number): PanelGeometry;
          isPaintActive(): boolean;
          isOpen(): boolean;
          paint(): void;
        }
      | undefined,
  ): void;
  setOnBeforeActivate(callback: (() => void) | undefined): void;
  setRightPanelMarkerProvider(
    provider: (() => RightPanelBarMarkerState | undefined) | undefined,
  ): void;
  setSelectedDelegatedNamesProvider(
    provider: (() => readonly string[] | "unknown" | undefined) | undefined,
  ): void;
  isActive(): boolean;
  paint(force?: boolean): void;
  onRightPanelGeometryChange(): void;
  restoreChildStateSequence(): string;
  /** Pane selection of the session zone (copy fix). */
  setSessionSelection?(selection: SessionSelection | undefined): string;
  selectionText?(selection: SessionSelection): string;
  /** Link under a cell of the session zone (pane link fix), raw. */
  linkAt?(point: SessionPoint, guard?: HistoryLinkGuard): string | undefined;
  /** Gate of the idle pass that links wrapped plain URLs. */
  setLinkifyGate?(gate: (() => boolean) | undefined): void;
  /** The idle linking pass itself (what to write), for the gate holder and tests. */
  linkifyWrappedUrls?(): string;
};

export type HistoryLinkGuard = {
  /** Exclusive column of a possibly cut row, relative to the visible history. */
  uncertainEndColumn(row: number): number | undefined;
  onCut(): void;
};

/** S2 effect port: one detached `h2a` call, tokens after the binary. */
export type StationCliRequest = Readonly<{
  args: readonly string[];
  cwd: string;
  /** Plan pins, added to the station environment. */
  env?: Readonly<Record<string, string>>;
}>;

export type StationCliResult =
  | Readonly<{ ok: true; stdout: string }>
  | Readonly<{
      ok: false;
      code: "binary-missing" | "timeout" | "exit-nonzero" | "spawn-error";
      exitCode?: number;
      stdout: string;
      stderr: string;
    }>;

export type StationRuntime = {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  now(): number;
  delay(ms: number): Promise<void>;
  onResize(listener: () => void): void;
  offResize(listener: () => void): void;
  onTerminate?(listener: () => void): void;
  offTerminate?(listener: () => void): void;
  saveTerminalReset?(sequence: string): void;
  /** Owner endpoints known on this machine. */
  endpoints(): readonly string[];
  /** A new connection to one owner host. */
  connect(socketPath: string): Promise<StationHostClient>;
  /** Proof that an unreachable endpoint is absent rather than unknown. */
  proveAbsent?(socketPath: string, failure: unknown): Promise<boolean>;
  /**
   * S2 relaunch effect (launch file and D1/D2 gestures share one queue).
   * Never throws. Absent ⇒ every relaunch gesture reports
   * `relaunch-unavailable` on its line.
   */
  execH2a?(request: StationCliRequest): Promise<StationCliResult>;
  /** Persist a portfolio group's open/closed choice (`layout.groups[].open`). */
  setPortfolioOpen?(groupKey: string, open: boolean): SetLayoutGroupOpenResult | void | Promise<SetLayoutGroupOpenResult | void>;
  /**
   * Put a pane selection on the system clipboard and primary selection (a
   * local tool such as wl-copy or xclip). OSC 52 is always written as well.
   */
  copyToClipboard?(text: string): void;
  /** Read the primary selection for a middle click in the session zone. */
  readPrimarySelection?(): Promise<string | undefined>;
  /**
   * Open a link Ctrl+clicked in the session zone: `xdg-open <url>` (fixed
   * argv, never a shell) once the URL is validated (http, https, local file).
   * Returns false when the URL was refused or no opener started.
   */
  openLink?(url: string): boolean;
};

export type StationRefusalReason =
  | "absent"
  | "ended"
  | "unknown-view"
  | "ambiguous-owner"
  | "host-silent"
  | "controlled-elsewhere"
  | "input-in-flight";

export type StationCardKind =
  | "controlled-elsewhere"
  | "ended"
  | "disappeared"
  | StationRefusalReason;

export type StationEvent =
  | { type: "idle" }
  | { type: "snapshot"; snapshot: RightPanelSnapshot }
  | {
      type: "displayed";
      sessionId: string;
      tab: string | undefined;
      socketPath: string;
      panelOpen: boolean;
      initial: boolean;
    }
  | { type: "same-session"; sessionId: string }
  | { type: "switch-refused"; sessionId: string; reason: StationRefusalReason }
  | { type: "card"; kind: StationCardKind; sessionId: string; text: string }
  | { type: "notice"; key: string }
  | { type: "input-dropped"; bytes: number; reason: "transition" | "no-session" | "closed" }
  | { type: "input-purged"; bytes: number; reason: "transition" | "queue-full" }
  /** #793: the activation gate actually opened for `epoch` (input may flow again). */
  | { type: "input-ready"; epoch: number; sessionId: string | undefined }
  | { type: "sentinel"; outcome: "answered" | "timeout" | "skipped" | "late-swallowed" }
  | {
      type: "guard";
      action: "kept" | "promoted" | "stale" | "released" | "reacquired" | "dropped";
      sessionId: string;
    }
  | { type: "lease-released"; sessionId: string }
  | { type: "reconnected"; sessionId: string }
  | { type: "gesture"; gesture: string; sessionId: string; outcome: string }
  | {
      type: "relaunch";
      key: string;
      phase: "queued" | "started" | "done" | "failed";
      code?: string;
    }
  /** Pane display: an image of the session painted (provisional or exact). */
  | { type: "frame"; sessionId: string; kind: "provisional" | "exact"; rows: number }
  /** Pane display: launch card shown, then the live screen (reason). */
  | {
      type: "launch";
      sessionId: string;
      phase: "card" | "live";
      reason?: "settled" | "deadline" | "forced";
      elapsedMs: number;
    }
  /** Pane display: history viewport opened, closed or poured into the terminal. */
  | { type: "history"; sessionId: string; action: "open" | "close" | "pour"; lines?: number }
  /** Pane link fix: a Ctrl+click on a link of the session (the URL is never in the event). */
  | { type: "link"; outcome: "opened" | "refused" }
  /** A decision row was run: shown, opened, focused, or refused with its reason. */
  | ({ type: "decision-action" } & DecisionRunV1)
  | { type: "closed"; reason: "detach" | "stdin-end" | "terminate" };

export type StationPanelOptions = {
  readonly side?: PanelSide;
  readonly width?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Replaces the live snapshot loader (tests and embedding). */
  readonly loadSnapshot?: (context: {
    currentSessionId: string | undefined;
    seenDecisionKeys: ReadonlySet<string>;
  }) => RightPanelSnapshot | Promise<RightPanelSnapshot>;
  readonly snapshotOptions?: Omit<
    BuildLiveRightPanelSnapshotOptions,
    "currentSessionId" | "seenDecisionKeys" | "nowMs" | "collectNative"
  >;
  readonly refreshIntervalMs?: number;
  /** Hydrate active portfolio immediately and remaining open portfolios lazily one at a time. */
  readonly progressive?: boolean;
};

export type StationOptions = {
  /** One bottom bar per displayed session (the attach controller of op.ts). */
  readonly createStatusBar: (sessionId: string) => StationStatusBar;
  readonly panel?: StationPanelOptions;
  /** Station state file; without it nothing is persisted. */
  readonly statePath?: string;
  /** Private directory of raw draft exports (default: next to the state). */
  readonly exportDir?: string;
  /** S2: a group title matched to the initial tab. */
  readonly group?: string;
  /** S2: list the relaunchable sessions without launching them. */
  readonly lazy?: boolean;
  /** S2: gateway posture passed to the station plan. */
  readonly forceGateway?: "gateway" | "direct";
  /**
   * L5 legacy tmux probe, run once bounded AFTER the first paint (never on
   * the critical path). Absent ⇒ no probe (S2 behavior preserved). `true`
   * enables the default bounded `tmux` reader; a `list` override injects a
   * simulated inventory for tests. Live legacy sessions are surfaced as
   * deferred (zero takeover, zero creation) until explicit owner handover.
   */
  readonly legacyTmuxProbe?: boolean | { list: () => Promise<readonly { name: string; live: boolean }[]>; timeoutMs?: number };
  readonly locale?: string;
  readonly tty?: string;
  readonly pid?: number;
  readonly sentinelTimeoutMs?: number;
  readonly onEvent?: (event: StationEvent) => void;
  readonly onCrashLog?: (entry: CrashLogEntry) => void;
};

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

type HostLink = {
  socketPath: string;
  client: StationHostClient;
  /** INJ L2 host: the legacy automation lease is closed server-side. */
  brokerProtected: boolean;
  /** S2 D1: the host can respawn a session in place (`softRespawn` ping). */
  softRespawn: boolean;
  /** Pane display: the host serves `snapshot` and `read-history`. */
  screenSnapshot: boolean;
  generation: string;
};

/** The launch card of a starting CLI (subject 3). */
type LaunchCard = {
  view: NativeSessionView;
  /** Station clock at which the CLI started. */
  startedAt: number;
  lastSeq: number;
  lastChangeAt: number;
  lastCardAt: number;
  preview: string[];
  forced: boolean;
};

/** The history viewport of the displayed session (subject 2, on demand). */
type HistoryViewport = {
  view: NativeSessionView;
  /** Rendering the pages belong to (`atSeq` of the host). */
  seq: number | undefined;
  total: number;
  lines: Map<number, string>;
  /** Rows of the screen at opening: the bottom of the scrollable range. */
  screen: readonly string[];
  screenWrapped?: readonly boolean[] | undefined;
  screenCols?: number;
  /** Lines scrolled up from the bottom of history + screen. */
  offset: number;
  /** Pages being read, by their `beforeLine` (-1: the last page). */
  loading: Map<number, Promise<void>>;
  /** Compatibility rendering when the host has no `read-history`. */
  local?: LocalHistoryRender;
  uncertainLineEnd?: Array<number | undefined>;
  linkMayBeCut?: boolean;
  pendingInput?: Buffer | undefined;
  pendingEscapeAt?: number | undefined;
};

type RelaunchEntry = {
  key: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  /**
   * Restorable row this entry was taken from, when any: the pump skips the
   * entry once the current snapshot withdraws its gesture (refused plan).
   */
  restorableKey?: string | undefined;
  /**
   * L5 pinned conversation this entry was taken from, when any: the pump
   * revalidates it against the fresh pinned snapshot (withdrawn, cached, or
   * owner-stopped pins never run) and releases its generation claim.
   */
  pinnedConvId?: string | undefined;
  /**
   * L5 atomic generation claim held by this entry (released when the entry
   * is withdrawn before exec or fails after exec; kept on success).
   */
  l5Claim?: { key: L5ClaimKey; opId: string; h2aRoot: string } | undefined;
  /** Portfolio workspace owning this relaunch entry (canonical groupKey + display title). */
  groupKey?: string | undefined;
  workspaceTitle?: string | undefined;
  /** Pending display to drop when this entry settles outside `running`. */
  pendingName?: string | undefined;
  pendingSessionId?: string | undefined;
  /**
   * NB-16: guard re-read at the head of the file, before the effect runs.
   * A refusal fails the entry with its code and never reaches the port.
   */
  beforeRun?: (() => Promise<{ ok: true } | { ok: false; code: string }>) | undefined;
};

/** S2 relaunch issue: the port output travels with every outcome. */
type RelaunchIssue =
  | Readonly<{ ok: true; stdout: string }>
  | Readonly<{ ok: false; code: string; stdout: string; stderr: string }>;

/**
 * S2 reason id → catalogued motif key. A `launch` row shows its file state
 * instead of a motif; any other code shows as-is.
 */
const RESTORABLE_REASON_TEXT_KEYS: Readonly<Record<string, string>> = {
  "launch-cap": "station.restorable.reason.launchCap",
  "resume-argv-unverified": "station.restorable.reason.resumeArgvUnverified",
  "unresolved-conversation": "station.restorable.reason.unresolvedConversation",
  "dual-host": "station.restorable.reason.dualHost",
  "unknown-view": "station.restorable.reason.unknownView",
  "portfolio-closed": "station.restorable.reason.portfolioClosed",
  "stopped-by-owner": "station.restorable.reason.stoppedByOwner",
};

/** S2 D-guard bound: terminal draft state waited at most this long. */
const DRAFT_TERMINAL_WAIT_MS = 2_000;
/** S2 D-guard poll slice on the harness clock. */
const DRAFT_TERMINAL_POLL_MS = 250;

type GuardLease = {
  lease: NativeTerminalControllerLease;
  socketPath: string;
  /** Logical time of the acquisition: older inventories cannot judge it. */
  since: number;
};

type InventoryView = {
  /** Logical time at which this inventory started being collected. */
  started: number;
  complete: boolean;
  sessions: Array<NativeTerminalSessionState & { socketPath: string }>;
  hosts: Array<{ socketPath: string; absent?: true; reason?: string }>;
};

type Displayed = {
  id: string;
  socketPath: string;
  label: string;
  tab: string | undefined;
  /** Canonical group key persisted in `station-state.json` (`ARCH.md §1 L1.1`). */
  tabKey: string | undefined;
  generation: string;
  incarnation: string;
};

type Request = { type: "activate"; sessionId: string; takeover: boolean; epoch: number };

type HoldResult =
  | { ok: true; lease: NativeTerminalControllerLease; wasGuard: boolean }
  | { ok: false; reason: StationRefusalReason; state?: NativeTerminalSessionState };

type HeldPress = Pick<RightPanelForwardedMouse, "button" | "x" | "y" | "mode" | "encoding">;

function stripInventory<C extends NativeInventoryClient>(
  inventory: NativeInventory<C>,
  started: number,
): InventoryView {
  return {
    started,
    complete: inventory.complete,
    sessions: inventory.sessions,
    hosts: inventory.hosts.map((host) => ({
      socketPath: host.socketPath,
      ...(host.absent ? { absent: true as const } : {}),
      ...(host.reason !== undefined ? { reason: host.reason } : {}),
    })),
  };
}

function isAlreadyControlled(error: unknown): boolean {
  return (
    error instanceof NativeTerminalRemoteError &&
    error.message.includes("already has a controller")
  );
}

function isStaleLease(error: unknown): boolean {
  return (
    error instanceof NativeTerminalRemoteError &&
    error.message === "stale terminal controller lease"
  );
}

/** A remote refusal is an answer of a live host; anything else is transport. */
function isHostAnswer(error: unknown): boolean {
  return error instanceof NativeTerminalRemoteError;
}

/** A sanctioned markdown file as viewer text: regular file under 512 KiB, control characters dropped. */
function readMarkdownDocument(path: string): string | undefined {
  try {
    const stat = statSync(path);
    // eslint-disable-next-line no-control-regex
    return !stat.isFile() || stat.size > 512 * 1024 ? undefined : readFileSync(path, "utf8").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  } catch { return undefined; }
}

function singleLine(text: string, max = 96): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim();
  const scalars = Array.from(clean);
  return scalars.length > max ? `${scalars.slice(0, max - 1).join("")}…` : clean;
}

function wrapText(text: string, width: number): string[] {
  if (width <= 0) return [text];
  const out: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const candidate = line.length === 0 ? word : `${line} ${word}`;
    if (panelDisplayColumns(candidate) <= width) {
      line = candidate;
      continue;
    }
    if (line.length > 0) out.push(line);
    line = "";
    let rest = word;
    while (panelDisplayColumns(rest) > width) {
      let cut = "";
      for (const ch of rest) {
        if (panelDisplayColumns(cut + ch) > width) break;
        cut += ch;
      }
      if (cut.length === 0) break;
      out.push(cut);
      rest = rest.slice(cut.length);
    }
    line = rest;
  }
  if (line.length > 0 || out.length === 0) out.push(line);
  return out;
}

/**
 * Synthetic release for a press that was forwarded to the session being left:
 * same button, same coordinates, in the encoding the press went out in
 * (r2 annex D). X10 compatibility mode 9 never reports releases.
 */
export function syntheticMouseRelease(press: HeldPress): string {
  if (press.mode === 9) return "";
  if (press.encoding === "sgr" || press.encoding === "sgr-pixel") {
    return `${ESC}[<${press.button};${press.x};${press.y}m`;
  }
  const released = (press.button & ~3) | 3;
  if (press.encoding === "urxvt") return `${ESC}[${released + 32};${press.x};${press.y}M`;
  if (press.encoding === "utf8") {
    if (press.x > 2015 || press.y > 2015) return "";
    return `${ESC}[M${String.fromCodePoint(released + 32, press.x + 32, press.y + 32)}`;
  }
  if (press.x > 223 || press.y > 223) return "";
  return `${ESC}[M${String.fromCharCode(released + 32, press.x + 32, press.y + 32)}`;
}

/** Card or confirmation shown in place of the panel list. */
class StationCardOverlay implements RightPanelOverlay {
  readonly #text: readonly string[];
  readonly #prompt: string;
  readonly #onConfirm: (() => void) | undefined;
  readonly #onClose: () => void;

  constructor(options: {
    text: readonly string[];
    prompt: string;
    onConfirm?: (() => void) | undefined;
    onClose: () => void;
  }) {
    this.#text = options.text;
    this.#prompt = options.prompt;
    this.#onConfirm = options.onConfirm;
    this.#onClose = options.onClose;
  }

  render(width: number, rows: number): readonly string[] {
    const lines = this.#text.flatMap((line) => wrapText(line, width));
    const prompt = wrapText(this.#prompt, width);
    return [...lines, "", ...prompt].slice(0, Math.max(0, rows));
  }

  handleKey(event: PanelInputEvent): boolean {
    if (event.type === "enter" && this.#onConfirm) {
      this.#onClose();
      this.#onConfirm();
    } else if (event.type === "escape" || (event.type === "enter" && !this.#onConfirm)) {
      this.#onClose();
    }
    return true;
  }
}

/** Pointer motion forwarded to a CLI: it has no echo worth an early read. */
function isMouseMotion(bytes: Buffer): boolean {
  const text = bytes.toString("latin1");
  const sgr = /^\x1b\[<(\d+);/.exec(text);
  const button = sgr ? Number(sgr[1]) : text.startsWith("\x1b[M") ? text.charCodeAt(3) - 32 : 0;
  return (button & 32) !== 0;
}

class Station {
  readonly #runtime: StationRuntime;
  readonly #options: StationOptions;
  readonly #stdin: NodeJS.ReadStream;
  readonly #stdout: NodeJS.WriteStream;
  readonly #locale: string;
  readonly #tty: string;
  readonly #pid: number;
  readonly #controllerId: string;
  readonly #sentinelTimeoutMs: number;
  readonly #logCrash: (entry: CrashLogEntry) => void;
  readonly #links = new Map<string, HostLink>();
  readonly #linking = new Map<string, Promise<HostLink>>();
  readonly #guards = new Map<string, GuardLease>();
  readonly #sizes = new Map<string, { cols: number; rows: number }>();
  readonly #stationUndo = new TerminalUndoRegistry();
  /** Endpoints proven absent, with the station time of the proof. */
  readonly #draftStatus = new Map<string, StationSessionDraftStatus>();

  /** Logical clock ordering inventories against lease acquisitions. */
  #clock = 0;
  #state: StationState = EMPTY_STATION_STATE;
  #panel!: RightPanelController;
  readonly #chats = new Map<string | undefined, SessionChatPane>();
  #refresher!: RightPanelSnapshotRefresher;
  #rawSnapshot: RightPanelSnapshot | undefined;
  #paneStops = new Set<string>();
  #inventory: InventoryView | undefined;
  #view: NativeSessionView | undefined;
  #bar: StationStatusBar | undefined;
  #displayed: Displayed | undefined;
  #gate: "open" | "frozen" = "frozen";
  #inputClosedUntilReconnect = false;
  #request: Request | undefined;
  #ended: "detach" | "stdin-end" | "terminate" | undefined;
  #exitCode = 0;
  #wake: (() => void) | undefined;
  #catchUpPending = false;
  #pendingLoss: SessionViewControllerLoss | undefined;
  #heldPress: HeldPress | undefined;
  /**
   * Pane selection in the session zone; `moved` once the drag left its cell,
   * `ctrl` when it started with Ctrl held (a Ctrl+click opens a link).
   */
  #selection: { sel: SessionSelection; moved: boolean; ctrl: boolean; dragging: boolean } | undefined;
  /** Last text copied by a pane selection (middle-click fallback). */
  #lastCopied = "";
  #outerFocus: "unknown" | "gained" | "lost" = "unknown";
  #sentinelWaiter: (() => void) | undefined;
  #sentinelCarry: Buffer = Buffer.alloc(0);
  /** inc5-5: the permanent P0 group was queued (ordinary pins never go first). */
  #l5P0Handled = false;
  #lateSentinels = 0;
  #lateTail: Buffer = Buffer.alloc(0);
  #lateTailStaleBytes: (() => number) | undefined;
  /** #793: only the current activation epoch may open the gate. */
  #activationEpoch = 0;
  #activationInFlight = false;
  #activationDropped = false;
  /** Bumped at every card presentation: earlier-received input must not confirm it. */
  #interactionEpoch = 0;
  /** Panel-header text currently owned by the activation status (undefined when none). */
  #statusText: string | undefined;
  #discardedStatusText: string | undefined;
  #pendingEscapeAt: number | undefined;
  #idlePollMs = IDLE_POLL_MIN_MS;
  /** A key was sent: the next pause is short, once (#796). */
  #echoRead = false;
  #statePollMs = STATE_POLL_MS;
  #nextStatePollAt = 0;
  #reconnectDelayMs = RECONNECT_MIN_MS;
  #titlePushed = false;
  #recoveryView: { view: DraftRecoveryView; ref: StationDraftRef } | undefined;
  #trackCache: TrackJournalCache | undefined;
  readonly #backgroundReads = new AbortController();
  /** S2: the station provides the transcript-scan cache (partitioned, 60 s TTL). */
  #scanCache = new TranscriptScanCache();
  /** L3.3: local `(owner, nodeId)` partitioned snapshot cache (non-authorizing). */
  #snapshotCache!: PartitionedSnapshotCache;
  /** L3.3: clicked/selected portfolios prioritized for hydration ahead of others. */
  readonly #hydrationPriorityQueue: string[] = [];
  readonly #hydrationPriorityListeners = new Set<() => void>();
  /** S2 relaunch file: one call in flight for the whole station. */
  #relaunchQueue: RelaunchEntry[] = [];
  #relaunchStates = new Map<
    string,
    { state: RightPanelRestorableRow["state"]; code?: string; startedAt?: number }
  >();
  /** Last repaint of a relaunch in flight (elapsed seconds, at most 1 Hz). */
  #relaunchProgressPaintedAt = 0;
  #relaunchInFlight: string | undefined;
  #pumpRunning = false;
  /** S2: D1 effects wait behind the file like every other relaunch. */
  #relaunchWaiters = new Map<string, (result: RelaunchIssue) => void>();
  /** S2: harness clock of the last uncertain port issue, if any. */
  #uncertainSince: number | undefined;
  /** S2 D1: sessions whose hard relaunch confirmation is armed. */
  #hardRespawnArmed = new Map<
    string,
    { pid: number; group: number | null; generation: string; incarnation: string }
  >();
  /** S2: relaunch targets watched for their first running observation. */
  #pendingDisplay: Array<{ sessionId?: string; name?: string; onlyIfIdle: boolean }> = [];
  /** S2: a human gesture already activated a line (no initial auto-display). */
  #humanActivatedLine = false;
  /** S2: the launch file already showed its first running session. */
  #launchAutoShown = false;
  /** Nothing is painted before the launch decided what to display. */
  #started = false;
  /** Set when the station is leaving: no connection may be opened or kept. */
  #closing = false;
  /**
   * Inventory connections handed to a snapshot load still in flight. The
   * progressive loader closes them when it settles, which can be after the
   * station left: the shutdown closes them so no socket outlives the station.
   */
  readonly #inventoryClients = new Set<StationHostClient>();
  /** True while the launch walks its candidates (no card per refusal). */
  #quietRefusals = false;
  /** Optimistic/in-memory portfolio open overrides keyed by canonical groupKey until reload settles. */
  #portfolioOverrides = new Map<string, { open: boolean; savedAt?: number }>();
  #portfolioWriteQueue: Promise<void> = Promise.resolve();
  /** Tracks previous portfolio open state per canonical groupKey to react to external open/close. */
  #previousWorkspaceOpen = new Map<string, boolean>();
  /** Tracks whether each workspace finished lazy hydration (keyed by canonical groupKey). */
  #previousWorkspaceLoaded = new Map<string, boolean>();
  /** Read-only incremental projector for `<h2aRoot>/registry/subagents*.jsonl` (`ARCH.md §1 L2.1`). */
  readonly #subagentProjector = new SubagentRegistryProjector();
  /** inc5-6: current-screen reader of live sessions for CLI questions (read only). */
  readonly #cliQuestions = new CliQuestionWatcher();
  /** Generation counter for progressive lazy portfolio hydration. */
  #hydrationGen = 0;
  /**
   * True once the progressive first load started. Every later load is complete
   * before it is shown, so a refresh never takes back a counter or a title.
   */
  #progressiveLoadStarted = false;
  /** Read-only lazy consultation mode (`--lazy` with configured `layout.groups`). */
  #consultationMode = false;
  /** Last seen `config.json` identity (mtime + size): a change forces one reload. */
  #configStamp: string | undefined;
  #configCheckedAt = 0;
  /** Initial snapshot refresh promise awaited before click-triggered launches. */
  #initialRefreshPromise: Promise<unknown> | undefined;
  /** True once the initial snapshot refresh has settled. */
  #initialRefreshDone = false;
  /** Deduplicates concurrent click probes per `convId`. */
  #pinnedActivationInFlight = new Set<string>();
  /** L5: pinned conversations already auto-queued once (open queues once). */
  #l5QueuedConvIds = new Set<string>();
  /** L5: generation claims kept after a successful exec, released once the pin is observed live. */
  #l5KeptClaims = new Map<string, { key: L5ClaimKey; opId: string; h2aRoot: string }>();
  /** L5: legacy tmux probe already ran once after the first paint. */
  #legacyTmuxProbed = false;
  /** L5: live legacy tmux sessions surfaced as deferred (zero takeover). */
  #legacyTmuxDeferred: Array<{ name: string; state: "deferred"; reason: string }> = [];
  /** Monotonic sequence counter coordinating snapshot refreshes and click-time external detections. */
  #snapshotSeq = 0;
  /** Click-time detected external active writers keyed by `convId`. */
  #externalActivePinned = new Map<string, { writer: ExternalActiveWriter; seq: number }>();
  /** Resolve waiters notified immediately when `#end(...)` runs (e.g. `readOutput`). */
  #endWaiters = new Set<() => void>();
  /** Pane display: last exact frame of each session, the provisional image of a switch. */
  readonly #frames = new Map<string, ScreenFrame>();
  /** Pane display: launch card of the displayed session, while its CLI starts. */
  #launch: LaunchCard | undefined;
  /** Pane display: history viewport of the displayed session, while open. */
  #history: HistoryViewport | undefined;
  #transcript: UnmanagedTranscriptView | undefined;
  #transcriptNextPoll = 0;
  #activationVersion = 0;

  constructor(runtime: StationRuntime, options: StationOptions) {
    this.#runtime = runtime;
    this.#options = options;
    this.#stdin = runtime.stdin;
    this.#stdout = runtime.stdout;
    this.#locale = options.locale ?? resolveHumanOutputLocale(options.lazy
      ? { H2A_LANG: process.env.H2A_LANG ?? "fr" }
      : process.env);
    this.#tty = options.tty ?? "not-a-tty";
    this.#pid = options.pid ?? process.pid;
    this.#controllerId = `h2a-station-${this.#pid}`;
    this.#sentinelTimeoutMs = options.sentinelTimeoutMs ?? STATION_SENTINEL_TIMEOUT_MS;
    this.#logCrash = options.onCrashLog ?? ((entry) => appendCrashLog("attach", entry));
  }

  // --- small helpers -------------------------------------------------------

  #t(key: string, vars: Readonly<Record<string, string | number>> = {}): string {
    return humanOutputText(key, this.#locale).replace(/\{(\w+)\}/g, (match, name: string) =>
      name in vars ? String(vars[name]) : match,
    );
  }

  #emit(event: StationEvent): void {
    try {
      this.#options.onEvent?.(event);
    } catch {
      /* an observer never breaks the station */
    }
  }

  #persist(next: StationState): void {
    this.#state = next;
    if (this.#consultationMode) return;
    if (this.#options.statePath !== undefined) writeStationState(this.#options.statePath, next);
  }

  /**
   * Remember the Décisions/Suivi share chosen by hand. Atomic rename, last
   * writer wins, no lock: a refused write (read-only HOME) is silent and the
   * panel keeps the share for this run. In consultation the in-memory tab
   * choices are never written: only this field is merged into the file.
   */
  #persistBottomPercent(percent: number): void {
    if (!this.#consultationMode) {
      this.#persist(withBottomPercent(this.#state, percent));
      return;
    }
    this.#state = withBottomPercent(this.#state, percent);
    const path = this.#options.statePath;
    if (path === undefined) return;
    const onDisk = readStationState(path);
    if (onDisk.status === "unreadable") return;
    writeStationState(path, withBottomPercent(onDisk.state, percent));
  }

  /**
   * Remember the panel width chosen by hand, like the bottom-zone share:
   * atomic rename, last writer wins, no lock, silent refusal. In
   * consultation only this field is merged into the file.
   */
  #persistPanelWidth(width: number): void {
    if (!this.#consultationMode) {
      this.#persist(withPanelWidth(this.#state, width));
      return;
    }
    this.#state = withPanelWidth(this.#state, width);
    const path = this.#options.statePath;
    if (path === undefined) return;
    const onDisk = readStationState(path);
    if (onDisk.status === "unreadable") return;
    writeStationState(path, withPanelWidth(onDisk.state, width));
  }

  #wakeLoop(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  async #pause(ms: number): Promise<void> {
    if (this.#request || this.#ended) return;
    await Promise.race([
      this.#runtime.delay(ms),
      new Promise<void>((resolve) => {
        this.#wake = resolve;
      }),
    ]);
    this.#wake = undefined;
  }

  #sessionLabel(sessionId: string): string {
    for (const workspace of this.#rawSnapshot?.workspaces ?? []) {
      const row = workspace.sessions.find((session) => session.id === sessionId);
      if (row) return row.label;
    }
    return sessionId;
  }

  #tabOf(sessionId: string): string | undefined {
    return this.#rawSnapshot?.workspaces.find((workspace) =>
      workspace.sessions.some((session) => session.id === sessionId),
    )?.title;
  }

  #tabKeyOf(sessionId: string): string | undefined {
    const ws = this.#rawSnapshot?.workspaces.find((workspace) =>
      workspace.sessions.some((session) => session.id === sessionId),
    );
    return ws ? workspaceKeyOf(ws) : undefined;
  }

  #resolveScopedGroupKeys(workspaces: readonly RightPanelWorkspace[]): Set<string> | undefined {
    const query = this.#options.group;
    if (query === undefined) return undefined;
    // Match exact canonical `groupKey` first.
    const exactKeyMatches = workspaces.filter((w) => workspaceKeyOf(w) === query);
    if (exactKeyMatches.length > 0) {
      return new Set(exactKeyMatches.map((w) => workspaceKeyOf(w)));
    }
    const syntheticGroups = workspaces.map((w) => ({
      title: w.title,
      ...(w.groupId !== undefined ? { id: w.groupId } : {}),
    }));
    const matched = matchLayoutGroupsByQuery(syntheticGroups, query);
    const keys = new Set<string>();
    for (const m of matched) {
      const idx = syntheticGroups.indexOf(m);
      if (idx >= 0) keys.add(workspaceKeyOf(workspaces[idx]!));
    }
    return keys;
  }

  #workspaceMatchesRestoreScope(workspace: RightPanelWorkspace): boolean {
    if (this.#options.group === undefined) return true;
    const scoped = this.#resolveScopedGroupKeys(
      this.#rawSnapshot?.workspaces ?? [workspace],
    );
    return scoped !== undefined && scoped.has(workspaceKeyOf(workspace));
  }

  #liveView(): NativeSessionView | undefined {
    const view = this.#view;
    return view && !view.terminalEnded ? view : undefined;
  }

  // --- hosts ---------------------------------------------------------------

  async #link(socketPath: string): Promise<HostLink> {
    if (this.#closing) throw new Error("station is closing");
    const existing = this.#links.get(socketPath);
    if (existing) return existing;
    const pending = this.#linking.get(socketPath);
    if (pending) return pending;
    const work = (async (): Promise<HostLink> => {
      const client = await this.#runtime.connect(socketPath);
      try {
        const ping = await client.ping();
        // A connection that completes after the station left is not kept:
        // an open socket would hold the process (and its leases) alive.
        if (this.#closing) throw new Error("station is closing");
        const link: HostLink = {
          socketPath,
          client,
          // Absent or not understood ⇒ compatibility guard (r4 §3.1, §4).
          brokerProtected: ping.composerBrokerVersion === 1,
          // S2 D1: in-place respawn needs the host soft-respawn capability.
          softRespawn: ping.softRespawn === true,
          screenSnapshot: ping.screenSnapshot === true && typeof client.snapshot === "function",
          generation: ping.generation,
        };
        this.#links.set(socketPath, link);
        return link;
      } catch (error) {
        client.close();
        throw error;
      }
    })().finally(() => {
      this.#linking.delete(socketPath);
    });
    this.#linking.set(socketPath, work);
    return work;
  }

  /** The connection is gone: so is every lease it carried. */
  #dropLink(socketPath: string): void {
    const link = this.#links.get(socketPath);
    if (!link) return;
    this.#links.delete(socketPath);
    try {
      link.client.close();
    } catch {
      /* already closed */
    }
    for (const [sessionId, guard] of this.#guards) {
      // The persisted guard stays: it is taken again after reconnection.
      if (guard.socketPath === socketPath) this.#guards.delete(sessionId);
    }
  }

  /** The session view never closes the host client it shares with the guards. */
  #isTtyResponder(): boolean {
    return (
      this.#stdin.isTTY === true &&
      (this.#stdout as { isTTY?: boolean }).isTTY === true &&
      process.env["TERM"] !== "dumb"
    );
  }

  #viewClient(link: HostLink): NativeTerminalAttachClient {
    const client = link.client;
    return {
      readOutput: (id, afterSeq, timeoutMs) => client.readOutput(id, afterSeq, timeoutMs),
      state: (id) => client.state(id),
      acquireController: (id, controllerId, activity, options) =>
        client.acquireController(id, controllerId, activity, options),
      ...(client.setControllerResponder
        ? {
            setControllerResponder: (lease: NativeTerminalControllerLease, enabled: boolean) =>
              client.setControllerResponder!(lease, enabled),
          }
        : {}),
      releaseController: (lease) => client.releaseController(lease),
      write: (lease, data) => client.write(lease, data),
      resize: (lease, cols, rows) => client.resize(lease, cols, rows),
      close: () => {},
    };
  }

  async #collectInventory(): Promise<NativeInventory<StationHostClient>> {
    const started = (this.#clock += 1);
    const inventory = await collectNativeInventory<StationHostClient>(
      this.#runtime.endpoints(),
      async (socketPath) => {
        if (this.#closing) throw new Error("station closing");
        const client = await this.#runtime.connect(socketPath);
        if (this.#closing) {
          try {
            client.close();
          } catch {
            /* ignore */
          }
          throw new Error("station closing");
        }
        // Tracked until closed, by its reader or by the shutdown.
        const close = client.close.bind(client);
        this.#inventoryClients.add(client);
        client.close = () => {
          this.#inventoryClients.delete(client);
          close();
        };
        return client;
      },
      this.#runtime.proveAbsent,
      this.#options.panel?.snapshotOptions?.registryPath,
    );
    // A slower, older collection never overwrites a newer one.
    if (this.#inventory === undefined || this.#inventory.started < started) {
      this.#inventory = stripInventory(inventory, started);
    }
    return inventory;
  }

  async #freshInventory(): Promise<InventoryView> {
    const inventory = await this.#collectInventory();
    for (const host of inventory.hosts) host.client?.close();
    return this.#inventory!;
  }

  async #resolveOwner(sessionId: string, fresh = false, requireComplete = false) {
    if (!fresh && this.#inventory) {
      const cached = resolveNativeOwner(sessionId, this.#inventory, requireComplete);
      if (cached.state === "found" && cached.session.status === "running") return cached;
    }
    return resolveNativeOwner(sessionId, await this.#freshInventory(), requireComplete);
  }

  // --- compatibility guards (hosts without the composer broker) -------------

  #setGuard(sessionId: string, lease: NativeTerminalControllerLease, socketPath: string): void {
    this.#guards.set(sessionId, { lease, socketPath, since: (this.#clock += 1) });
  }

  #dropGuard(sessionId: string, action: "stale" | "dropped" | "released"): void {
    this.#guards.delete(sessionId);
    this.#persist(withoutCompatGuard(this.#state, sessionId));
    this.#emit({ type: "guard", action, sessionId });
  }

  /** A guard is ours only while the host still shows our exact lease. */
  #guardIsCurrent(guard: GuardLease, state: NativeTerminalSessionState): boolean {
    return (
      state.status === "running" &&
      state.generation === guard.lease.generation &&
      state.incarnation === guard.lease.incarnation &&
      state.controllerEpoch === guard.lease.epoch
    );
  }

  /** Retire guards the inventory proves stale; the shared client stays open. */
  #reconcileGuards(inventory: InventoryView): void {
    for (const [sessionId, guard] of this.#guards) {
      // An inventory collected before the guard was taken says nothing of it.
      if (inventory.started <= guard.since) continue;
      const state = inventory.sessions.find(
        (session) => session.id === sessionId && session.socketPath === guard.socketPath,
      );
      if (state === undefined) {
        if (inventory.complete) this.#dropGuard(sessionId, "stale");
        continue;
      }
      if (!this.#guardIsCurrent(guard, state)) this.#dropGuard(sessionId, "stale");
    }
  }

  /**
   * Take the persisted guards again on a host without the broker: after a
   * relaunch or a reconnection, never by force, only for the same incarnation.
   */
  async #reacquireGuards(link: HostLink): Promise<void> {
    if (link.brokerProtected) return;
    for (const [sessionId, persisted] of Object.entries(this.#state.compatGuards)) {
      if (this.#guards.has(sessionId) || sessionId === this.#displayed?.id) continue;
      const known = this.#inventory?.sessions.find((session) => session.id === sessionId);
      if (known !== undefined && known.socketPath !== link.socketPath) continue;
      let state: NativeTerminalSessionState;
      try {
        state = await link.client.state(sessionId);
      } catch (error) {
        if (isDefinitiveNativeTerminalAbsence(error)) this.#dropGuard(sessionId, "dropped");
        continue;
      }
      if (state.status !== "running" || !sameSessionIdentity(state, persisted)) {
        this.#dropGuard(sessionId, "dropped");
        continue;
      }
      if (state.controlled) continue;
      try {
        const lease = await link.client.acquireController(sessionId, this.#controllerId, "human", {
          pid: this.#pid,
          tty: this.#tty,
        });
        if (!sameSessionIdentity(state, lease)) {
          await link.client.releaseController(lease).catch(() => {});
          this.#dropGuard(sessionId, "dropped");
          continue;
        }
        this.#setGuard(sessionId, lease, link.socketPath);
        this.#persist(
          withCompatGuard(this.#state, sessionId, {
            generation: lease.generation,
            incarnation: lease.incarnation,
          }),
        );
        this.#emit({ type: "guard", action: "reacquired", sessionId });
      } catch {
        /* held elsewhere meanwhile: the line shows it, the guard is not forced */
      }
    }
  }

  async #reacquireAllGuards(): Promise<void> {
    const sockets = new Set<string>();
    for (const sessionId of Object.keys(this.#state.compatGuards)) {
      const owner = this.#inventory?.sessions.find((session) => session.id === sessionId);
      if (owner) sockets.add(owner.socketPath);
      else if (this.#inventory?.complete) this.#dropGuard(sessionId, "dropped");
    }
    for (const socketPath of sockets) {
      try {
        await this.#reacquireGuards(await this.#link(socketPath));
      } catch {
        /* an unreachable host keeps its persisted guards for the next attempt */
      }
    }
  }

  // --- snapshot -------------------------------------------------------------

  /**
   * Hot reload of the layout: every snapshot load re-reads `config.json`
   * (`readRemoteConfig`), and a change of the file (mtime or size, one
   * `stat` at most every 500 ms, no lock) forces a reload right away instead
   * of waiting for the next periodic refresh.
   */
  #refreshOnConfigChange(): void {
    if (this.#options.panel?.snapshotOptions?.config !== undefined) return;
    const now = this.#runtime.now();
    if (now - this.#configCheckedAt < 500) return;
    this.#configCheckedAt = now;
    let stamp: string;
    try {
      const st = statSync(this.#panelConfigPath());
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      stamp = "absent";
    }
    if (this.#configStamp === undefined) {
      this.#configStamp = stamp;
      return;
    }
    if (stamp !== this.#configStamp) {
      this.#configStamp = stamp;
      void this.#refresher.maybeRefresh(true);
    }
  }

  #panelConfigPath(): string {
    const panel = this.#options.panel, opts = panel?.snapshotOptions;
    const env = opts?.env ?? panel?.env ?? process.env;
    return resolveConfigPath(opts?.home ? { ...env, HOME: opts.home } : env);
  }

  #effectiveSnapshotConfig(): RemoteCliConfig | undefined {
    const baseConfig = this.#options.panel?.snapshotOptions?.config;
    if (baseConfig === undefined || this.#portfolioOverrides.size === 0) {
      return baseConfig;
    }
    return {
      ...baseConfig,
      ...(baseConfig.layout
        ? {
            layout: {
              ...baseConfig.layout,
              ...(baseConfig.layout.groups
                ? {
                    groups: baseConfig.layout.groups.map((g, idx) => {
                      const gKey = layoutGroupKey(g, idx);
                      const override =
                        this.#portfolioOverrides.get(gKey) ??
                        this.#portfolioOverrides.get(`title:${g.title}`);
                      return override !== undefined ? { ...g, open: override.open } : g;
                    }),
                  }
                : {}),
            },
          }
        : {}),
    };
  }

  #applyPortfolioOverridesToSnapshot(
    snapshot: RightPanelSnapshot,
    loadSeq?: number,
  ): RightPanelSnapshot {
    const hasExplicitConfig = this.#options.panel?.snapshotOptions?.config !== undefined;
    let changed = false;
    const workspaces = snapshot.workspaces.map((ws) => {
      const wKey = workspaceKeyOf(ws);
      const override = this.#portfolioOverrides.get(wKey);
      if (override === undefined) return ws;
      // A refresh started after a successful write can observe external edits.
      if (!hasExplicitConfig && loadSeq !== undefined &&
          override.savedAt !== undefined && loadSeq > override.savedAt) {
        this.#portfolioOverrides.delete(wKey);
        return ws;
      }
      if ((ws.open !== false) === override.open) return ws;
      changed = true;
      return { ...ws, open: override.open };
    });
    return changed ? { ...snapshot, workspaces } : snapshot;
  }

  #prioritizePortfolioHydration(groupKey: string | undefined): void {
    if (!groupKey) return;
    const idx = this.#hydrationPriorityQueue.indexOf(groupKey);
    if (idx >= 0) this.#hydrationPriorityQueue.splice(idx, 1);
    this.#hydrationPriorityQueue.unshift(groupKey);
    for (const listener of [...this.#hydrationPriorityListeners]) listener();
  }

  /**
   * ARCH.md §1 L3.1: recheck `stopped-by-owner` under the registry lock
   * immediately before any PTY launch (non-blocking lock probe in the station
   * UI loop; fails closed if the lock is held or the registry is unreadable).
   */
  #checkOwnerStopUnderLockIfLive(target: {
    convId?: string;
    id?: string;
    managedName?: string;
  }): { ok: true } | { ok: false; code: string; detail?: string } {
    const snapshotOpts = this.#options.panel?.snapshotOptions;
    const hasLiveRegistry =
      this.#options.panel?.loadSnapshot === undefined || snapshotOpts?.registryPath !== undefined;
    if (!hasLiveRegistry) return { ok: true };
    if (
      target.convId === undefined &&
      target.id === undefined &&
      target.managedName === undefined
    ) {
      return { ok: true };
    }
    const check = checkOwnerStopUnderLock(target, {
      ...(snapshotOpts?.registryPath !== undefined ? { path: snapshotOpts.registryPath } : {}),
      waitForLock: false,
    });
    if (check.state === "unknown") {
      return { ok: false, code: "registry-unknown", detail: check.reason };
    }
    if (check.stoppedByOwner) {
      return {
        ok: false,
        code: "stopped-by-owner",
        ...(check.stopIntentState !== undefined ? { detail: check.stopIntentState } : {}),
      };
    }
    return { ok: true };
  }

  #quickInitialPortfolioSnapshot(): RightPanelSnapshot | undefined {
    const snapshotOpts = this.#options.panel?.snapshotOptions;
    const env = snapshotOpts?.env ?? this.#options.panel?.env ?? process.env;
    let config = this.#effectiveSnapshotConfig();
    if (config === undefined) {
      try {
        config = readRemoteConfig(this.#panelConfigPath());
      } catch {
        config = undefined;
      }
    }
    const layoutCfg = resolvePanelLayout(config);
    const localIndexed: Array<{ group: (typeof layoutCfg.groups)[number]; index: number }> = [];
    for (let idx = 0; idx < layoutCfg.groups.length; idx += 1) {
      const g = layoutCfg.groups[idx]!;
      if (!g.remote) localIndexed.push({ group: g, index: idx });
    }
    if (localIndexed.length === 0) return undefined;

    const home = snapshotOpts?.home ?? homedir();
    const src = join(home, "src");
    const registryRead = loadRegistry(snapshotOpts?.registryPath);
    const registryEntries = registryRead.state === "ok" ? registryRead.entries : [];
    const partition = resolveLocalSnapshotPartition({
      env,
      ...(snapshotOpts?.partition !== undefined ? { partition: snapshotOpts.partition } : {}),
      layoutCfg,
      registryEntries,
    });

    // ARCH.md §1 L3.3: reuse a valid `(owner, nodeId)` partitioned snapshot seed
    // when fresh (< 60 s) and matching visibility & revision. Returned rows are
    // strictly sanitized (`cached: true`, `loaded: false` on open groups, zero
    // relaunch tokens).
    const cachedSeed = this.#snapshotCache.get(partition, this.#runtime.now());
    if (
      cachedSeed !== undefined &&
      (!this.#consultationMode || cachedSeed.workspaces.some((w) => (w.pinned?.length ?? 0) > 0))
    ) {
      return cachedSeed;
    }

    if (this.#consultationMode) {
      const quickRoles = buildManagerRoleMaps(layoutCfg.groups);
      const workspaces: RightPanelWorkspace[] = localIndexed.map(({ group: g, index }) => {
        const { pinned: rawPinned, unsupportedSchemaVersion } = resolvePinnedRowsForGroup({
          group: g,
          home,
          registryEntries,
          ...quickRoles,
          cached: true,
          ...(this.#options.forceGateway !== undefined
            ? { forceGateway: this.#options.forceGateway }
            : {}),
        });
        // Cached seed rows NEVER carry execution authorization tokens (`ARCH.md §1 L3.3`).
        const pinned: RightPanelPinnedRow[] = rawPinned.map((pin) => {
          const { relaunch: _stripped, ...rest } = pin;
          return { ...rest, cached: true };
        });
        const isOpen = isLayoutGroupOpen(g);
        const isQuarantined =
          unsupportedSchemaVersion !== undefined || g.readOnlyReason !== undefined;
        const stoppedCount = pinned.filter((p) => p.stoppedByOwner === true).length;
        const hydrationState: RightPanelWorkspaceHydrationState = isQuarantined
          ? "quarantined"
          : !isOpen
            ? "closed"
            : "loading";
        return {
          title: g.title,
          groupKey: layoutGroupKey(g, index),
          ...(isValidUlid(g.id) ? { groupId: g.id } : {}),
          ...(isValidUlid(g.parentGroupId) ? { parentGroupId: g.parentGroupId } : {}),
          ...(g.order !== undefined ? { order: g.order } : {}),
          isConfiguredGroup: true,
          ...(g.permanent === true ? { permanent: true } : {}),
          ...(typeof g.managerConvId === "string" && g.managerConvId.length > 0 ? { managerConvId: g.managerConvId } : {}),
          ...(g.readOnlyReason !== undefined ? { readOnlyReason: g.readOnlyReason } : {}),
          ...(g.open !== undefined ? { open: g.open } : {}),
          loaded: isQuarantined || !isOpen,
          cached: true,
          hydrationState,
          ...(Array.isArray(g.projects) ? { members: [...g.projects] } : {}),
          ...projectWorkspaceAssignments(g),
          ...(pinned.length > 0
            ? { pinSummary: { total: pinned.length, stoppedByOwner: stoppedCount, active: 0 } }
            : {}),
          sessionCount: pinned.length,
          sessions: [],
          pinned,
          ...(unsupportedSchemaVersion !== undefined ? { unsupportedSchemaVersion } : {}),
        };
      });
      if (
        layoutCfg.inactiveProjects.length > 0 &&
        !workspaces.some((w) => w.groupKey === SYNTHETIC_INACTIFS_GROUP_KEY)
      ) {
        workspaces.push({
          title: "Inactifs",
          groupKey: SYNTHETIC_INACTIFS_GROUP_KEY,
          isConfiguredGroup: false,
          open: false,
          loaded: true,
          cached: true,
          hydrationState: "closed",
          members: [...layoutCfg.inactiveProjects],
          sessionCount: 0,
          sessions: [],
          pinned: [],
        });
      }
      return buildRightPanelSnapshot({
        currentSessionId: this.#displayed?.id ?? "",
        groups: workspaces,
        decisions: [],
        degraded: registryRead.state === "unknown",
        cached: true,
        partition,
      });
    }

    const countsByProject = new Map<string, number>();
    if (registryRead.state === "ok") {
      const seenManaged = new Set<string>();
      for (const e of registryRead.entries) {
        if (!isManagedLocalKind(e.kind) || e.source !== "run") continue;
        if (e.endedAt !== undefined || e.sessionClass !== "human") continue;
        if (
          e.delegationOrigin !== undefined ||
          e.delegatorInstance !== undefined ||
          e.delegatorTmuxSession !== undefined ||
          e.parent !== undefined
        ) {
          continue;
        }
        const project = projectForCwd(src, e.cwd);
        if (!project) continue;
        const managedKey = e.tmuxSession ?? `h2a-${e.id}`;
        if (seenManaged.has(managedKey)) continue;
        seenManaged.add(managedKey);
        countsByProject.set(project, (countsByProject.get(project) ?? 0) + 1);
      }
    }

    // ARCH.md §1 L3.3: NEVER mark `loaded: true` with `sessions: []` placeholder
    // on an open non-quarantined portfolio! Open groups stay `loaded: false`,
    // `hydrationState: "loading"`, `cached: true` until real hydration completes.
    const workspaces: RightPanelWorkspace[] = localIndexed.map(({ group: g, index }) => {
      const isOpen = isLayoutGroupOpen(g);
      let count = 0;
      for (const project of g.projects ?? []) {
        count += countsByProject.get(project) ?? 0;
      }
      const unsupportedSv = isUnsupportedLayoutGroupVersion(g)
        ? typeof g.schemaVersion === "number"
          ? g.schemaVersion
          : -1
        : undefined;
      const isQuarantined = unsupportedSv !== undefined || g.readOnlyReason !== undefined;
      const hydrationState: RightPanelWorkspaceHydrationState = isQuarantined
        ? "quarantined"
        : !isOpen
          ? "closed"
          : "loading";
      const pins = Array.isArray(g.pinned) ? g.pinned : [];
      const stoppedPins = pins.filter(
        (p) => isConversationStoppedByOwner(registryEntries, { convId: p.convId }).stoppedByOwner,
      ).length;
      return {
        title: g.title,
        groupKey: layoutGroupKey(g, index),
        ...(isValidUlid(g.id) ? { groupId: g.id } : {}),
        ...(isValidUlid(g.parentGroupId) ? { parentGroupId: g.parentGroupId } : {}),
        ...(g.order !== undefined ? { order: g.order } : {}),
        isConfiguredGroup: true,
        ...(g.permanent === true ? { permanent: true } : {}),
        ...(typeof g.managerConvId === "string" && g.managerConvId.length > 0 ? { managerConvId: g.managerConvId } : {}),
        ...(g.readOnlyReason !== undefined ? { readOnlyReason: g.readOnlyReason } : {}),
        ...(unsupportedSv !== undefined ? { unsupportedSchemaVersion: unsupportedSv } : {}),
        ...(g.open !== undefined ? { open: g.open } : {}),
        loaded: isQuarantined || !isOpen,
        cached: true,
        hydrationState,
        ...(Array.isArray(g.projects) ? { members: [...g.projects] } : {}),
        ...(pins.length > 0
          ? { pinSummary: { total: pins.length, stoppedByOwner: stoppedPins, active: 0 } }
          : {}),
        sessionCount: count,
        sessions: [],
      };
    });
    if (
      layoutCfg.inactiveProjects.length > 0 &&
      !workspaces.some((w) => w.groupKey === SYNTHETIC_INACTIFS_GROUP_KEY)
    ) {
      workspaces.push({
        title: "Inactifs",
        groupKey: SYNTHETIC_INACTIFS_GROUP_KEY,
        isConfiguredGroup: false,
        open: false,
        loaded: true,
        cached: true,
        hydrationState: "closed",
        members: [...layoutCfg.inactiveProjects],
        sessionCount: 0,
        sessions: [],
      });
    }

    return buildRightPanelSnapshot({
      currentSessionId: this.#displayed?.id ?? "",
      groups: workspaces,
      decisions: [],
      degraded: registryRead.state === "unknown",
      cached: true,
      partition,
    });
  }

  async #loadSnapshot(seenDecisionKeys: ReadonlySet<string>): Promise<RightPanelSnapshot> {
    const loadSeq = ++this.#snapshotSeq;
    const panel = this.#options.panel;
    let snapshot: RightPanelSnapshot;
    let hydrated: (() => RightPanelSnapshot | undefined) | undefined;
    if (panel?.loadSnapshot) {
      snapshot = await panel.loadSnapshot({
        currentSessionId: this.#displayed?.id,
        seenDecisionKeys,
      });
      await this.#freshInventory().catch(() => {});
    } else {
      const env = panel?.snapshotOptions?.env ?? panel?.env;
      const effectiveConfig = this.#effectiveSnapshotConfig();
      const useProgressive =
        !this.#progressiveLoadStarted &&
        (panel?.progressive === true ||
          (panel?.progressive !== false &&
            panel?.snapshotOptions?.trackSources === undefined &&
            panel?.snapshotOptions?.scanReader === undefined));
      if (useProgressive) this.#progressiveLoadStarted = true;
      const gen = this.#hydrationGen;
      let latestPartial: RightPanelSnapshot | undefined;
      refreshPendingMuseConvIds({
        registryPath: panel?.snapshotOptions?.registryPath,
        home: panel?.snapshotOptions?.home,
        env,
      });
      snapshot = await buildLiveRightPanelSnapshot({
        ...panel?.snapshotOptions,
        ...(effectiveConfig !== undefined ? { config: effectiveConfig } : {}),
        ...(this.#consultationMode ? { consultationMode: true } : {}),
        currentSessionId: this.#displayed?.id ?? "",
        ...(env !== undefined ? { env } : {}),
        nowMs: this.#runtime.now(),
        seenDecisionKeys,
        signal: this.#backgroundReads.signal,
        ...(this.#trackCache !== undefined ? { trackCache: this.#trackCache } : {}),
        subagentProjector: this.#subagentProjector,
        cliQuestions: this.#cliQuestions,
        // S2: the station never reads tmux: the photo scope is
        // `known: false`, never "known and empty", so tmux sessions and
        // legacy tabs list under "view unknown" instead of relaunching.
        listTmux: async () => ({ known: false as const }),
        // S2: the station always provides the scan cache, snapshot cache and gateway
        // posture; the loader computes the restore plan from its own photo.
        scanCache: this.#scanCache,
        snapshotCache: this.#snapshotCache,
        ...(useProgressive
          ? {
              progressivePortfolios: {
                ...(this.#options.group ?? this.#state.activeTab
                  ? { initialTab: this.#options.group ?? this.#state.activeTab }
                  : {}),
                isAborted: () => this.#ended !== undefined || gen !== this.#hydrationGen,
                popNextPriorityGroup: () => this.#hydrationPriorityQueue.shift(),
                subscribePriority: (listener) => {
                  this.#hydrationPriorityListeners.add(listener);
                  return () => {
                    this.#hydrationPriorityListeners.delete(listener);
                  };
                },
                onPortfolioHydrated: (partial) => {
                  if (this.#ended !== undefined || gen !== this.#hydrationGen) return;
                  latestPartial = this.#applyPortfolioOverridesToSnapshot(partial, loadSeq);
                  this.#refresher.adopt(latestPartial);
                  this.#applySnapshot(latestPartial);
                },
              },
            }
          : {}),
        ...(this.#options.forceGateway !== undefined
          ? { forceGateway: this.#options.forceGateway }
          : {}),
        // One inventory feeds the panel rows, the owners and the guard checks.
        collectNative: () => this.#collectInventory(),
      });
      if (useProgressive) {
        hydrated = () => latestPartial;
      } else {
        // Complete: it supersedes a first hydration still running.
        this.#hydrationGen += 1;
      }
    }
    if (this.#portfolioOverrides.size > 0) {
      snapshot = this.#applyPortfolioOverridesToSnapshot(snapshot, loadSeq);
    }
    if (this.#inventory) this.#reconcileGuards(this.#inventory);
    await this.#refreshDraftStatus(snapshot).catch(() => {});
    for (const [convId, entry] of this.#externalActivePinned) {
      if (entry.seq <= loadSeq) {
        this.#externalActivePinned.delete(convId);
      }
    }
    // Portfolios hydrated during the reads above are already on screen: the
    // first pass must not replace them with its own, less complete, view.
    return hydrated?.() ?? snapshot;
  }

  /** Ask every host that offers the INJ port for the lines it knows about. */
  async #refreshDraftStatus(snapshot: RightPanelSnapshot): Promise<void> {
    const bySocket = new Map<string, string[]>();
    for (const workspace of snapshot.workspaces) {
      if (workspace.open === false) continue;
      for (const row of workspace.sessions) {
        const owner = this.#inventory?.sessions.find((session) => session.id === row.id);
        if (!owner) continue;
        const list = bySocket.get(owner.socketPath) ?? [];
        list.push(row.id);
        bySocket.set(owner.socketPath, list);
      }
    }
    for (const [socketPath, sessionIds] of bySocket) {
      let link: HostLink;
      try {
        link = await this.#link(socketPath);
      } catch {
        continue;
      }
      if (!link.brokerProtected || typeof link.client.draftStatus !== "function") {
        for (const id of sessionIds) this.#draftStatus.delete(id);
        continue;
      }
      try {
        const statuses = await link.client.draftStatus(sessionIds);
        for (const id of sessionIds) {
          const status = statuses[id];
          if (status) this.#draftStatus.set(id, status);
          else this.#draftStatus.delete(id);
        }
      } catch {
        /* keep the last known lines: an unreadable source never reads as clear */
      }
    }
    this.#refreshRecoveryView();
  }

  #draftRecoveryState(status: StationSessionDraftStatus | undefined): RightPanelDraftRecoveryState {
    const drafts = status?.drafts ?? [];
    if (drafts.some((draft) => draft.draft === "saved-for-recovery")) return "saved-for-recovery";
    if (drafts.some((draft) => draft.draft === "restoring-on-ready")) return "restoring-on-ready";
    if (status?.submission === "uncertain" || drafts.some((d) => d.submission === "uncertain")) {
      return "uncertain";
    }
    return "none";
  }

  #decorateRow(row: RightPanelSession): RightPanelSession {
    const state = this.#inventory?.sessions.find((session) => session.id === row.id);
    const link = state ? this.#links.get(state.socketPath) : undefined;
    const guard = this.#guards.get(row.id);
    const displayedHere = row.id === (this.#transcript?.id ?? this.#displayed?.id);
    const ours = guard !== undefined || (row.id === this.#displayed?.id && this.#liveView()?.active !== undefined);
    const status = this.#draftStatus.get(row.id);
    const manualPin = (state as { manualPin?: unknown } | undefined)?.manualPin === true;
    const draftCapability: RightPanelDraftCapabilityState | undefined =
      link === undefined
        ? "unknown"
        : !link.brokerProtected
          ? "refused-no-capability"
          : status?.refusal === "refused-no-draft-adapter"
            ? "refused-no-draft-adapter"
            : undefined;

    const extraBadges: string[] = [];
    if (manualPin) extraBadges.push(this.#t("station.badge.manualPin"));

    const extraRows: RightPanelExtraRow[] = [];
    if (status?.refusal) extraRows.push({ id: "refusal", text: status.refusal });
    if (status?.submission && status.submission !== "submitted") {
      extraRows.push({ id: "submission", text: `submission: ${status.submission}` });
    }
    if (status?.droppedOnAppExit !== undefined && status.droppedOnAppExit > 0) {
      extraRows.push({
        id: "dropped",
        text: `${status.droppedOnAppExit} dropped-on-app-exit`,
      });
    }
    for (const draft of status?.drafts ?? []) {
      if (draft.draft === "untouched") continue;
      extraRows.push({
        id: `draft:${draft.applicationIncarnation}:${draft.requestId}`,
        text:
          draft.draft === "restoring-on-ready"
            ? "restoring-on-ready"
            : draft.draft === "restored"
              ? "restored"
              : this.#t("station.row.draftKept"),
        activatable: true,
      });
    }
    // S2 D1: in-place relaunch of the process in place, confirmed and naming
    // what is terminated. Facets `cli` and `other` never offer it: the CLI is
    // alive there, this is not a D1 (r2 `:271`). Unverified argv or
    // conversation shows the motif instead of the gesture (r2 `:279`).
    if (link !== undefined && state?.status === "running") {
      const facet = state.applicationFacet;
      // A `shell` first plane is the fallback shell by construction (r2 `:241`).
      if (facet === "shell") extraBadges.push(this.#t("station.badge.shellExited"));
      if (facet === "shell" || facet === undefined || facet === "unknown") {
        if (!row.tool || !resumeArgvVerified(row.tool)) {
          extraRows.push({
            id: "respawn-unavailable",
            text: this.#t("station.restorable.reason.resumeArgvUnverified"),
            whenSelected: true,
          });
        } else if (row.resumeConversationVerified !== true) {
          extraRows.push({
            id: "respawn-unavailable",
            text: this.#t("station.restorable.reason.unresolvedConversation"),
            whenSelected: true,
          });
        } else {
          extraRows.push({
            id: "respawn-in-place",
            text: this.#t("station.row.respawn"),
            activatable: true,
            whenSelected: true,
          });
        }
      }
    }
    // Contextual gestures: shown under the selected row, always confirmed.
    if (this.#paneStops.has(row.id)) {
      extraRows.push({ id: "pane-stopping", text: this.#t("station.stop.stopping") });
    } else if (state && (!state.controlled || ours) && paneStopFence(state) &&
      hasPaneStopPort(link?.client) && livePaneStopRow(this.#rawSnapshot, row.id)) {
      extraRows.push({
        id: "pane-stop",
        text: this.#t(state.applicationFacet === "shell" ? "station.stop.session" : "station.stop.action"),
        activatable: true,
        whenSelected: true,
      });
    }
    if (link !== undefined && state?.status === "running") {
      if (!link.brokerProtected && !displayedHere) {
        if (guard) {
          extraRows.push({
            id: "guard-release",
            text: `⚑ ${this.#t("station.row.guardRelease")}`,
            activatable: true,
            whenSelected: true,
          });
        } else if (!state.controlled) {
          extraRows.push({
            id: "guard-keep",
            text: `⚑ ${this.#t("station.row.guardKeep")}`,
            activatable: true,
            whenSelected: true,
          });
        }
      }
      if (link.brokerProtected && typeof link.client.setManualPin === "function") {
        extraRows.push({
          id: manualPin ? "pin-remove" : "pin-set",
          text: this.#t(manualPin ? "station.row.pinRemove" : "station.row.pinSet"),
          activatable: true,
          whenSelected: true,
        });
      }
    }

    const { draftCapability: _capability, extraBadges: _badges, extraRows: _rows, ...base } = row;
    return {
      ...base,
      displayedHere: row.stoppedByOwner === true ? false : displayedHere,
      controlledElsewhere: row.stoppedByOwner === true ? false : state?.controlled === true && !ours,
      compatGuard: guard !== undefined,
      ...(draftCapability !== undefined ? { draftCapability } : {}),
      draftRecovery: this.#draftRecoveryState(status),
      ...(extraBadges.length > 0 ? { extraBadges } : {}),
      ...(extraRows.length > 0 ? { extraRows } : {}),
    };
  }

  #decorateRestorableRow(row: RightPanelRestorableRow): RightPanelRestorableRow {
    const progress = this.#relaunchStates.get(row.key);
    const state = progress?.state ?? row.state;
    const code = progress?.code ?? row.code;
    const motifKey = RESTORABLE_REASON_TEXT_KEYS[row.reason];
    const reasonText =
      row.reasonText ??
      (motifKey !== undefined ? this.#t(motifKey) : row.reason === "launch" ? undefined : row.reason);
    // NB-14: outside --lazy a capped row with a gesture shows its motif
    // alone while it waits: the deferred state text names --lazy. The row
    // state stays `deferred`; only the painted text drops it (the view
    // renders an empty state text as motif-only).
    // B-10: only the waiting state drops its text. Once the file owns the
    // row (queued, launching) or settles it (ended, failed), the file state
    // paints: a failure must never look like a neutral motif.
    const cappedOutsideLazy =
      row.reason === "launch-cap" &&
      row.relaunch !== undefined &&
      state === "deferred" &&
      this.#options.lazy !== true;
    return {
      ...row,
      state,
      ...(code !== undefined ? { code } : {}),
      ...(reasonText !== undefined ? { reasonText } : {}),
      stateText: cappedOutsideLazy
        ? ""
        : this.#restorableStateText(state, code, progress?.startedAt),
    };
  }

  /**
   * State line of a restorable row. A relaunch in flight for a second or
   * more says for how long, so a slow resume never looks frozen.
   */
  #restorableStateText(
    state: RightPanelRestorableRow["state"],
    code: string | undefined,
    startedAt: number | undefined,
  ): string {
    if (state === "launching" && startedAt !== undefined) {
      const seconds = Math.floor((this.#runtime.now() - startedAt) / 1_000);
      if (seconds >= 1) {
        return this.#t("station.restorable.state.launchingFor", { seconds });
      }
    }
    return this.#t(`station.restorable.state.${state}`, { code: code ?? "unknown" });
  }

  /**
   * Header of the restorable section: the rows worth a line, the folded
   * scans apart, and the relaunch file progress — readable while collapsed.
   */
  #restorableHeader(rows: readonly RightPanelRestorableRow[]): string {
    const grouped = groupRestorableRows(rows);
    let header = this.#t("station.restorable.header", {
      count: grouped.archivedCount > 0 ? grouped.useful.length : rows.length,
    });
    if (grouped.archivedCount > 0) {
      header += ` ${this.#t("station.restorable.archivedSuffix", { archived: grouped.archivedCount })}`;
    }
    const running = rows.filter((row) => row.state === "launching").length;
    const queued = rows.filter((row) => row.state === "queued").length;
    if (running > 0) {
      header += ` · ${this.#t("station.restorable.progress", { running, queued })}`;
    }
    return header;
  }

  /** Repaint the elapsed time of a relaunch in flight, at most once a second. */
  #tickRelaunchProgress(): void {
    if (this.#relaunchInFlight === undefined || this.#ended) return;
    const now = this.#runtime.now();
    if (now - this.#relaunchProgressPaintedAt < 1_000) return;
    this.#relaunchProgressPaintedAt = now;
    this.#redecorate();
  }

  #decoratePinnedRow(pin: RightPanelPinnedRow): RightPanelPinnedRow {
    const key = `pinned:${pin.convId}`;
    const progress = this.#relaunchStates.get(key);
    const liveState =
      pin.sessionId !== undefined
        ? this.#inventory?.sessions.find((s) => s.id === pin.sessionId && s.status === "running")
        : undefined;
    const displayedHere = this.#transcript
      ? this.#transcript.id === `pinned:${pin.convId}`
      : pin.sessionId !== undefined && pin.sessionId === this.#displayed?.id;
    const ours =
      (pin.sessionId !== undefined && this.#guards.has(pin.sessionId)) ||
      (pin.sessionId !== undefined && pin.sessionId === this.#displayed?.id && this.#liveView()?.active !== undefined);
    const externalOverride =
      pin.sessionId === undefined ? this.#externalActivePinned.get(pin.convId)?.writer : undefined;
    const activeElsewhere = pin.activeElsewhere ?? externalOverride;
    if (activeElsewhere !== undefined && pin.sessionId === undefined) {
      return {
        ...pin,
        displayedHere: false,
        controlledElsewhere: false,
        activeElsewhere,
        state: "deferred",
        reason: "active ailleurs",
        relaunch: undefined,
      };
    }
    const state = progress?.state ?? pin.state;
    const code = progress?.code ?? pin.code;
    return {
      ...pin,
      displayedHere,
      controlledElsewhere: liveState?.controlled === true && !ours,
      ...(state !== undefined ? { state } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(state === "launching" || state === "failed"
        ? { stateText: this.#restorableStateText(state, code, progress?.startedAt) }
        : {}),
    };
  }

  #decorate(snapshot: RightPanelSnapshot): RightPanelSnapshot {
    // S2: the parent no longer counts dead sessions; the station plan lists
    // them under `restorable`, one row each. The relaunch file progress and
    // the localised motif/state lines merge here.
    return {
      ...snapshot,
      displayedSessionId: this.#displayed?.id,
      workspaces: snapshot.workspaces.map((workspace) => ({
        ...workspace,
        sessions: workspace.sessions.map((row) => this.#decorateRow(row)),
        ...(workspace.pinned !== undefined
          ? { pinned: workspace.pinned.map((pin) => this.#decoratePinnedRow(pin)) }
          : {}),
        ...(workspace.restorable !== undefined
          ? ((): Pick<RightPanelSnapshot["workspaces"][number], "restorable" | "restorableHeader"> => {
              const restorable = workspace.restorable.map((row) =>
                this.#decorateRestorableRow(row),
              );
              return { restorable, restorableHeader: this.#restorableHeader(restorable) };
            })()
          : {}),
      })),
      // S2: a refused restore plan says its reason once, in the foot.
      ...(snapshot.restorablePlanRefused !== undefined
        ? {
            footerRows: [
              this.#t("station.restorable.planRefused", {
                reason: singleLine(snapshot.restorablePlanRefused),
              }),
            ],
          }
        : {}),
    };
  }

  #cancelQueuedForGroup(groupKey: string, fallbackTitle?: string): number {
    const droppedKeys: string[] = [];
    const droppedPendingNames = new Set<string>();
    this.#relaunchQueue = this.#relaunchQueue.filter((entry) => {
      const matches =
        entry.groupKey !== undefined
          ? entry.groupKey === groupKey
          : fallbackTitle !== undefined && entry.workspaceTitle === fallbackTitle;
      if (!matches) return true;
      droppedKeys.push(entry.key);
      if (entry.pendingName !== undefined) droppedPendingNames.add(entry.pendingName);
      // L5: closing cancels queued starts (live PTYs untouched) and releases
      // their generation claims so a later open may queue them once again.
      if (entry.l5Claim !== undefined) {
        releaseClaimL5(entry.l5Claim.h2aRoot, entry.l5Claim.key, entry.l5Claim.opId);
      }
      if (entry.pinnedConvId !== undefined) this.#l5QueuedConvIds.delete(entry.pinnedConvId);
      return false;
    });
    for (const key of droppedKeys) {
      if (this.#relaunchStates.get(key)?.state === "queued") {
        this.#relaunchStates.delete(key);
      }
      const waiter = this.#relaunchWaiters.get(key);
      if (waiter) {
        this.#relaunchWaiters.delete(key);
        waiter({ ok: false, code: "portfolio-closed", stdout: "", stderr: "" });
      }
    }
    if (droppedPendingNames.size > 0) {
      this.#pendingDisplay = this.#pendingDisplay.filter(
        (p) => p.name === undefined || !droppedPendingNames.has(p.name),
      );
    }
    return droppedKeys.length;
  }

  #applySnapshot(snapshot: RightPanelSnapshot): void {
    this.#rawSnapshot = snapshot;
    const decorated = this.#decorate(snapshot);
    this.#panel.setSnapshot(decorated);
    this.#bar?.paint(false);
    this.#emit({ type: "snapshot", snapshot: decorated });
    // Detect portfolios closed or opened externally (CLI / another station)
    // or newly hydrated lazily, keyed by canonical groupKey (`ARCH.md §1 L1.1 & L1.3`).
    let cancelledAny = false;
    // L5 strict pinning: a snapshot carrying pins is pin-only (unpinned rows
    // contribute zero automatic starts); pin-less snapshots keep the legacy
    // restorable queue untouched.
    const l5mode = this.#snapshotHasL5Pins(snapshot);
    for (const workspace of snapshot.workspaces) {
      const wKey = workspaceKeyOf(workspace);
      const wasOpen = this.#previousWorkspaceOpen.get(wKey);
      const isOpen = workspace.open !== false;
      const wasLoaded = this.#previousWorkspaceLoaded.get(wKey);
      const isLoaded = workspace.loaded !== false;
      this.#previousWorkspaceOpen.set(wKey, isOpen);
      this.#previousWorkspaceLoaded.set(wKey, isLoaded);
      // L5: a pin observed live releases its kept generation claim (the live
      // state, not the claim, now guards it; a later death claims anew).
      for (const pin of workspace.pinned ?? []) {
        if (pin.sessionId !== undefined) {
          const kept = this.#l5KeptClaims.get(pin.convId);
          if (kept !== undefined) {
            releaseClaimL5(kept.h2aRoot, kept.key, kept.opId);
            this.#l5KeptClaims.delete(pin.convId);
          }
        }
      }
      if (wasOpen === true && !isOpen) {
        // External close (e.g. `h2a layout close` or another station): cancel
        // queued launches for this group while keeping live PTYs untouched.
        if (this.#cancelQueuedForGroup(wKey, workspace.title) > 0) {
          cancelledAny = true;
        }
        continue;
      }
      if (
        this.#started &&
        !this.#consultationMode &&
        !(this.#portfolioOverrides.has(wKey) && this.#portfolioOverrides.get(wKey)?.savedAt === undefined) &&
        snapshot.cached !== true &&
        workspace.cached !== true &&
        isOpen &&
        isLoaded
      ) {
        if (l5mode) {
          if (wasOpen === false) {
            this.#queueL5Pins([workspace]);
          } else if (wasLoaded === false && this.#workspaceMatchesRestoreScope(workspace)) {
            this.#queueL5Pins([workspace]);
          }
        } else if (workspace.restorable !== undefined) {
          if (wasOpen === false) {
            this.#startRelaunchFile(workspace.restorable, wKey, workspace.title);
          } else if (wasLoaded === false && this.#workspaceMatchesRestoreScope(workspace)) {
            this.#startRelaunchFile(workspace.restorable, wKey, workspace.title);
          }
        }
      }
    }
    if (cancelledAny && !this.#ended) {
      const updated = this.#decorate(snapshot);
      this.#panel.setSnapshot(updated);
      this.#bar?.paint(false);
    }
    // S2: a watched relaunch target switches at its first running observation.
    void this.#maybePendingDisplay();
  }

  /** Re-derive the station marks (displayed, guards, drafts) without a reload. */
  #redecorate(): void {
    if (this.#rawSnapshot) this.#applySnapshot(this.#rawSnapshot);
  }

  // A switch can commit after the last snapshot or during the active-writer probe.
  // Hold the layout lock through dispatch only, never while waiting for the child.
  #dispatchRelaunch(entry: RelaunchEntry, run: () => Promise<StationCliResult>): Promise<StationCliResult> | RelaunchIssue {
    if (entry.pinnedConvId === undefined) return run();
    const refused = { ok: false, code: "plan-refused", stdout: "", stderr: "" } as const;
    const config = this.#effectiveSnapshotConfig();
    const path = config ? undefined : this.#panelConfigPath();
    const fd = path === undefined ? undefined : tryAcquireFileLock(path);
    if (path !== undefined && fd === undefined) return refused;
    try {
      const groups = normalizeLayoutConfig((config ?? readRemoteConfig(path)).layout).groups;
      const matches = groups.flatMap(g => (g.pinned ?? []).filter(p => p.convId === entry.pinnedConvId).map(() => g));
      const group = matches[0];
      if (!group || matches.length !== 1 || group.readOnlyReason || group.remote ||
          !isLayoutGroupOpen(group) || layoutGroupKey(group) !== entry.groupKey) return refused;
      return run();
    } finally {
      if (fd !== undefined && path !== undefined) releaseFileLock(fd, path);
    }
  }

  // --- S2 relaunch file -------------------------------------------------------

  /**
   * One detached `h2a` call; absent port or throw ⇒ a named issue, never a
   * throw. The port output travels with every outcome so a JSON issue stays
   * readable on `exit-nonzero` too (r4 §5).
   */
  async #execRelaunch(entry: RelaunchEntry): Promise<RelaunchIssue> {
    const exec = this.#runtime.execH2a;
    if (!exec) return { ok: false, code: "relaunch-unavailable", stdout: "", stderr: "" };
    try {
      const result = await this.#dispatchRelaunch(entry, () => exec({ args: entry.args, cwd: entry.cwd, env: entry.env }));
      return result.ok
        ? { ok: true, stdout: result.stdout }
        : { ok: false, code: result.code, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    } catch {
      return { ok: false, code: "spawn-error", stdout: "", stderr: "" };
    }
  }

  #enqueueRelaunch(
    entry: RelaunchEntry,
    front: boolean,
    onSettled?: (result: RelaunchIssue) => void,
  ): boolean {
    if (
      this.#relaunchQueue.some((queued) => queued.key === entry.key) ||
      this.#relaunchInFlight === entry.key
    ) {
      return false;
    }
    if (front) this.#relaunchQueue.unshift(entry);
    else this.#relaunchQueue.push(entry);
    if (onSettled !== undefined) this.#relaunchWaiters.set(entry.key, onSettled);
    this.#relaunchStates.set(entry.key, { state: "queued" });
    this.#emit({ type: "relaunch", key: entry.key, phase: "queued" });
    this.#pumpRelaunchFile();
    if (!this.#ended) this.#redecorate();
    return true;
  }

  /**
   * S2 D1: an effect behind the file, awaited by its gesture. The loop never
   * awaits the file itself (r2 `:281`): the waiter settles with the entry.
   */
  #enqueueRelaunchAndWait(entry: RelaunchEntry): Promise<RelaunchIssue> {
    if (this.#ended) {
      return Promise.resolve({ ok: false, code: "station-closing", stdout: "", stderr: "" });
    }
    return new Promise((resolve) => {
      if (!this.#enqueueRelaunch(entry, true, resolve)) {
        resolve({ ok: false, code: "already-queued", stdout: "", stderr: "" });
      }
    });
  }

  /**
   * S2 launch file at station start: exactly the `launch` decisions of the
   * plan, in plan order. Capped rows keep their D2 gesture outside the file.
   */
  #startRelaunchFile(
    rows: readonly RightPanelRestorableRow[],
    groupKey?: string,
    workspaceTitle?: string,
  ): void {
    if (this.#consultationMode) return;
    for (const row of rows) {
      // ARCH.md §1 L3.1 & L3.3: cached rows and owner-stopped rows NEVER authorize launches.
      if (row.cached === true || row.reason === "stopped-by-owner") continue;
      if (row.relaunch === undefined || row.reason !== "launch") continue;
      if (this.#options.lazy === true) {
        this.#relaunchStates.set(row.key, { state: "deferred" });
        continue;
      }
      const prevState = this.#relaunchStates.get(row.key)?.state;
      if (prevState === "queued" || prevState === "launching" || prevState === "ended") continue;
      const env: Record<string, string> = {};
      for (const pin of row.relaunch.env) {
        const at = pin.indexOf("=");
        if (at > 0) env[pin.slice(0, at)] = pin.slice(at + 1);
      }
      if (this.#relaunchQueue.some((queued) => queued.key === row.key)) continue;
      const relaunch = row.relaunch;
      const convId = extractResumedConvIdFromArgv(relaunch.args);
      this.#relaunchQueue.push({
        key: row.key,
        args: [...relaunch.args],
        cwd: relaunch.cwd,
        env,
        restorableKey: row.key,
        ...(groupKey !== undefined ? { groupKey } : {}),
        ...(workspaceTitle !== undefined ? { workspaceTitle } : {}),
        ...(relaunch.name !== undefined ? { pendingName: relaunch.name } : {}),
        ...(convId !== undefined
          ? {
              beforeRun: async () => {
                const check = await this.#probeActiveWriterForConvId(convId, relaunch.name);
                if (check.kind === "native" || check.kind === "external") {
                  return { ok: false, code: "active-elsewhere" };
                }
                return { ok: true };
              },
            }
          : {}),
      });
      this.#relaunchStates.set(row.key, { state: "queued" });
      this.#emit({ type: "relaunch", key: row.key, phase: "queued" });
      // At launch the station shows the first relaunched session running —
      // once, only while nothing is displayed and no gesture was made.
      if (relaunch.name !== undefined) {
        this.#pendingDisplay.push({ name: relaunch.name, onlyIfIdle: true });
      }
    }
    if (!this.#ended) this.#redecorate();
    this.#pumpRelaunchFile();
  }

  // --- L5 strict pinning ------------------------------------------------------

  /** h2a root for L5 generation claims (isolated via snapshotOptions in tests). */
  #l5ClaimRoot(): string {
    const opts = this.#options.panel?.snapshotOptions;
    if (opts?.h2aRoot !== undefined && opts.h2aRoot.length > 0) return opts.h2aRoot;
    const registryPath = opts?.registryPath ?? resolveRegistryPath();
    return dirname(registryPath);
  }

  /** L5 mode: the snapshot carries pinned rows (pin-less layouts keep legacy behavior). */
  #snapshotHasL5Pins(snapshot: RightPanelSnapshot): boolean {
    return snapshot.workspaces.some((w) => (w.pinned?.length ?? 0) > 0);
  }

  /**
   * Order snapshot pinned rows per L5 startupOrder: permanent supervisor
   * (managerConvId) first, remaining permanent pins, then ordinary OPEN
   * groups by (order, id). Suspends permanent pins without a verified
   * supervisor (E5) and flags duplicate convIds (0 starts, visible reason).
   */
  #orderedL5Pins(
    workspaces: readonly RightPanelWorkspace[],
    scopedKeys?: ReadonlySet<string>,
  ): {
    ordered: Array<{ workspace: RightPanelWorkspace; pin: RightPanelPinnedRow; groupKey: string }>;
    duplicates: ReadonlySet<string>;
    p0Suspended: boolean;
  } {
    const counts = new Map<string, number>();
    for (const w of workspaces) {
      for (const p of w.pinned ?? []) {
        counts.set(p.convId, (counts.get(p.convId) ?? 0) + 1);
      }
    }
    const duplicates = new Set<string>();
    for (const [convId, n] of counts) {
      if (n > 1) duplicates.add(convId);
    }
    const eligibleWs = workspaces.filter((w) => {
      if (w.open === false || w.loaded === false || w.cached === true) return false;
      if (w.isConfiguredGroup === false) return false;
      if (scopedKeys !== undefined && !scopedKeys.has(workspaceKeyOf(w))) return false;
      return (w.pinned?.length ?? 0) > 0;
    });
    const permanents = eligibleWs.filter((w) => w.permanent === true);
    const ordered: Array<{ workspace: RightPanelWorkspace; pin: RightPanelPinnedRow; groupKey: string }> = [];
    let p0Suspended = false;
    if (permanents.length === 1) {
      const p0 = permanents[0]!;
      const pins = [...(p0.pinned ?? [])];
      const mgr = p0.managerConvId;
      const at = mgr ? pins.findIndex((p) => p.convId === mgr) : -1;
      if (!mgr || at < 0) {
        p0Suspended = true;
      } else {
        const first = pins.splice(at, 1)[0]!;
        for (const pin of [first, ...pins]) {
          ordered.push({ workspace: p0, pin, groupKey: workspaceKeyOf(p0) });
        }
      }
    } else if (permanents.length > 1) {
      p0Suspended = true;
    }
    const ordinary = eligibleWs
      .filter((w) => w.permanent !== true)
      .sort((a, b) => {
        const ao = a.order;
        const bo = b.order;
        if (typeof ao === "number" && typeof bo === "number" && ao !== bo) return ao - bo;
        if (typeof ao === "number") return -1;
        if (typeof bo === "number") return 1;
        const aid = a.groupId ?? a.groupKey ?? a.title;
        const bid = b.groupId ?? b.groupKey ?? b.title;
        if (aid !== bid) return aid < bid ? -1 : 1;
        return 0;
      });
    for (const w of ordinary) {
      for (const pin of w.pinned ?? []) {
        ordered.push({ workspace: w, pin, groupKey: workspaceKeyOf(w) });
      }
    }
    return { ordered, duplicates, p0Suspended };
  }

  /**
   * Queue eligible L5 pins in startup order (normal mode only; consultation
   * queues zero). Each pin is queued once per open; duplicates, O2-gated
   * third-party conductors, and unclaimable generations are skipped with a
   * visible deferred reason and retried on later refreshes when transient.
   */
  #queueL5Pins(
    workspaces: readonly RightPanelWorkspace[],
    scopedKeys?: ReadonlySet<string>,
  ): void {
    if (this.#consultationMode) return;
    // inc5-5: swarm first, even when a portfolio hydrates before the permanent
    // P0 group (the portfolio of the session shown last is hydrated first).
    // Until P0 is hydrated, ordinary pins wait; once it is, P0 and every
    // hydrated portfolio in scope are queued together, in startup order.
    if (!this.#l5P0Handled) {
      const all = this.#rawSnapshot?.workspaces ?? workspaces;
      const inScope = (w: RightPanelWorkspace): boolean =>
        scopedKeys !== undefined
          ? scopedKeys.has(workspaceKeyOf(w))
          : this.#workspaceMatchesRestoreScope(w);
      const p0 = all.find(
        (w) =>
          w.permanent === true &&
          w.isConfiguredGroup !== false &&
          w.open !== false &&
          (w.pinned?.length ?? 0) > 0 &&
          inScope(w),
      );
      if (p0 !== undefined && (p0.loaded === false || p0.cached === true)) return;
      this.#l5P0Handled = true;
      if (p0 !== undefined) {
        workspaces = all;
        scopedKeys = new Set(all.filter(inScope).map((w) => workspaceKeyOf(w)));
      }
    }
    const { ordered, duplicates, p0Suspended } = this.#orderedL5Pins(workspaces, scopedKeys);
    if (ordered.length === 0 && !p0Suspended && duplicates.size === 0) return;
    const snapshotOpts = this.#options.panel?.snapshotOptions;
    const env = snapshotOpts?.env ?? this.#options.panel?.env ?? process.env;
    const partition = resolveLocalSnapshotPartition({ env });
    const h2aRoot = this.#l5ClaimRoot();
    let registryEntries: readonly RegistryEntry[] = [];
    let registryOk = true;
    try {
      const read = loadRegistry(snapshotOpts?.registryPath);
      if (read.state === "unknown") registryOk = false;
      else registryEntries = read.entries;
    } catch {
      registryOk = false;
    }
    // Visible suspension markers (E5 / duplicates) even when nothing queues.
    if (p0Suspended) {
      for (const w of workspaces) {
        if (w.permanent !== true) continue;
        for (const pin of w.pinned ?? []) {
          this.#relaunchStates.set(`pinned:${pin.convId}`, {
            state: "deferred",
            code: P0_SUPERVISOR_SUSPENDED_REASON,
          });
        }
      }
    }
    for (const convId of duplicates) {
      this.#relaunchStates.set(`pinned:${convId}`, {
        state: "deferred",
        code: AMBIGUOUS_PIN_REASON,
      });
    }
    if (!registryOk) return;
    for (const slot of ordered) {
      const { pin } = slot;
      const key = `pinned:${pin.convId}`;
      if (pin.relaunch === undefined || pin.cached === true || pin.stoppedByOwner === true) continue;
      if (pin.sessionId !== undefined) continue;
      if (duplicates.has(pin.convId)) continue;
      if (this.#l5QueuedConvIds.has(pin.convId)) continue;
      if (this.#options.lazy === true) {
        this.#relaunchStates.set(key, { state: "deferred" });
        continue;
      }
      const prevState = this.#relaunchStates.get(key)?.state;
      if (prevState === "queued" || prevState === "launching" || prevState === "ended") continue;
      if (this.#relaunchQueue.some((queued) => queued.key === key)) continue;
      // O2: third-party conductors never auto-recover (visible reason).
      const gate = recoveryAllowedForOriginalDelegator({
        pin: { convId: pin.convId, label: pin.label },
        heads: [],
        registryEntries,
      });
      if (!gate.allowed) {
        this.#relaunchStates.set(key, { state: "deferred", code: O2_PENDING_REASON });
        continue;
      }
      const claimKey: L5ClaimKey = {
        owner: partition.ownerKey,
        nodeId: partition.nodeId,
        agent: pin.label,
        scope: pin.convId,
        generation: "g0",
      };
      const claim = atomicClaimL5(h2aRoot, claimKey);
      if (!claim.claimed) {
        this.#relaunchStates.set(key, { state: "deferred", code: claim.reason });
        continue;
      }
      const envRecord: Record<string, string> = {};
      for (const entry of pin.relaunch.env) {
        const at = entry.indexOf("=");
        if (at > 0) envRecord[entry.slice(0, at)] = entry.slice(at + 1);
      }
      const relaunch = pin.relaunch;
      const convId = pin.convId;
      this.#relaunchQueue.push({
        key,
        args: [...relaunch.args],
        cwd: relaunch.cwd,
        env: envRecord,
        pinnedConvId: convId,
        l5Claim: { key: claimKey, opId: claim.opId, h2aRoot },
        groupKey: slot.groupKey,
        workspaceTitle: slot.workspace.title,
        ...(relaunch.name !== undefined ? { pendingName: relaunch.name } : {}),
        beforeRun: async () => {
          const check = await this.#probeActiveWriterForConvId(convId, relaunch.name);
          if (check.kind === "native" || check.kind === "external") {
            return { ok: false, code: "active-elsewhere" };
          }
          return { ok: true };
        },
      });
      this.#l5QueuedConvIds.add(convId);
      this.#relaunchStates.set(key, { state: "queued" });
      this.#emit({ type: "relaunch", key, phase: "queued" });
      if (relaunch.name !== undefined) {
        this.#pendingDisplay.push({ name: relaunch.name, onlyIfIdle: true });
      }
    }
    if (!this.#ended) this.#redecorate();
    this.#pumpRelaunchFile();
  }

  /**
   * L5 bounded legacy-tmux probe, run once AFTER the first paint (never on
   * the critical path). Live legacy sessions are surfaced as deferred with
   * a visible notice; zero takeover, zero creation, zero forced handover.
   */
  async #probeLegacyTmuxOnce(): Promise<void> {
    if (this.#legacyTmuxProbed) return;
    this.#legacyTmuxProbed = true;
    const opt = this.#options.legacyTmuxProbe;
    if (opt === undefined || opt === false) return;
    try {
      const timeoutMs = typeof opt === "object" ? (opt.timeoutMs ?? 500) : 500;
      const lister =
        typeof opt === "object"
          ? opt.list
          : async (): Promise<readonly { name: string; live: boolean }[]> => {
              const mod = (await import("../tmux.js")) as {
                listLocalSessionsWithDiagnostics?: () => { sessions?: Array<{ name?: string }> };
              };
              const res = mod.listLocalSessionsWithDiagnostics?.();
              const sessions = Array.isArray(res?.sessions) ? res.sessions : [];
              return sessions
                .filter((s) => typeof s.name === "string")
                .map((s) => ({ name: s.name as string, live: true }));
            };
      const sessions = await Promise.race([
        lister(),
        new Promise<readonly { name: string; live: boolean }[]>((resolve) =>
          setTimeout(() => resolve([]), timeoutMs),
        ),
      ]);
      const deferred = deferLegacyTmuxSessions(sessions);
      this.#legacyTmuxDeferred = [...deferred];
      if (deferred.length > 0 && !this.#ended) {
        this.#emit({ type: "notice", key: "station.notice.legacyTmuxDeferred" });
        this.#stdout.write(
          `[h2a] ${String(deferred.length)} session(s) tmux historique(s) différée(s) : passation explicite owner requise (0 reprise forcée)\r\n`,
        );
      }
    } catch {
      // A bounded probe never breaks the station.
    }
  }

  async #persistPortfolioOpen(
    targetKey: string,
    open: boolean,
  ): Promise<SetLayoutGroupOpenResult> {
    try {
      const raw = await (this.#runtime.setPortfolioOpen ?? writePortfolioOpen)(targetKey, open);
      if (raw === undefined) {
        // Legacy test double without a return value.
        return { ok: true, status: "saved", found: true, changed: true, groupKey: targetKey };
      }
      return raw;
    } catch (error) {
      return {
        ok: false,
        status: "error",
        found: false,
        changed: false,
        groupKey: targetKey,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  #togglePortfolio(tabTitle: string, open: boolean, explicitGroupKey?: string): void {
    const ws = this.#rawSnapshot?.workspaces.find((w) =>
      explicitGroupKey !== undefined
        ? workspaceKeyOf(w) === explicitGroupKey
        : w.title === tabTitle,
    );
    const groupKey = ws ? workspaceKeyOf(ws) : (explicitGroupKey ?? `title:${tabTitle}`);
    const displayTitle = ws?.title ?? tabTitle;

    // ARCH.md §1 L1.3: reserve persistent actions to real configured groups.
    if ((ws && !isPersistentPortfolioWorkspace(ws)) || !isRealLayoutGroupKey(groupKey)) {
      this.#panel.setConsultationGroupOpen(groupKey, undefined);
      this.#redecorate();
      return;
    }

    const persistArg =
      this.#runtime.setPortfolioOpen && ws?.groupKey === undefined && explicitGroupKey === undefined
        ? displayTitle
        : groupKey;
    if (ws?.permanent === true && !open) {
      this.#panel.setConsultationGroupOpen(groupKey, undefined);
      const message = displayTitle + ": portefeuille permanent";
      this.#emit({ type: "card", kind: "absent", sessionId: groupKey, text: message });
      this.#panel.setPortfolioWriteError(message);
      return;
    }

    const override: { open: boolean; savedAt?: number } = { open };
    this.#portfolioOverrides.set(groupKey, override);
    this.#panel.setPortfolioWriteError(undefined);
    this.#portfolioWriteQueue = this.#portfolioWriteQueue.then(async () => {
      if (this.#ended || this.#closing) return;
      const result = await this.#persistPortfolioOpen(persistArg, open);
      if (this.#ended || this.#closing || this.#portfolioOverrides.get(groupKey) !== override) return;
      if (!result.ok) {
        const message = result.reason === "config-lock-timeout"
          ? `${displayTitle} : échec, verrou indisponible`
          : `${displayTitle} : échec d’enregistrement`;
        const detail = result.reason ?? result.status;
        this.#emit({ type: "card", kind: "absent", sessionId: groupKey, text: `${message} (${detail})` });
        this.#panel.setPortfolioWriteError(message);
        return;
      }
      override.savedAt = ++this.#snapshotSeq;
      if (!this.#consultationMode && open) void this.#openPortfolioAndQueue(groupKey, displayTitle);
    });
    this.#previousWorkspaceOpen.set(groupKey, open);

    if (!open) {
      this.#cancelQueuedForGroup(groupKey, displayTitle);
      if (this.#rawSnapshot) {
        this.#rawSnapshot = {
          ...this.#rawSnapshot,
          workspaces: this.#rawSnapshot.workspaces.map((candidate) =>
            workspaceKeyOf(candidate) === groupKey ? { ...candidate, open: false } : candidate,
          ),
        };
        if (this.#consultationMode) {
          this.#panel.setConsultationGroupOpen(groupKey, false);
          this.#redecorate();
          return;
        }
        const activeWs = this.#rawSnapshot.workspaces[this.#panel.activeTabIndex];
        if (activeWs && workspaceKeyOf(activeWs) === groupKey) {
          const fallbackOpen = this.#rawSnapshot.workspaces.find(
            (candidate) => workspaceKeyOf(candidate) !== groupKey && candidate.open !== false,
          );
          if (fallbackOpen) {
            const fallbackKey = workspaceKeyOf(fallbackOpen);
            this.#persist(withActiveTab(this.#state, fallbackKey));
            this.#panel.selectTabByKey(fallbackKey);
          }
        }
        this.#redecorate();
      }
      void this.#refresher.maybeRefresh(true);
      return;
    }

    // Opening a closed portfolio: in `--lazy` consultation mode, persist `open: true`
    // and update the view while launching NOTHING.
    if (this.#consultationMode) {
      if (this.#rawSnapshot) {
        this.#rawSnapshot = {
          ...this.#rawSnapshot,
          workspaces: this.#rawSnapshot.workspaces.map((candidate) =>
            workspaceKeyOf(candidate) === groupKey ? { ...candidate, open: true } : candidate,
          ),
        };
      }
      this.#panel.setConsultationGroupOpen(groupKey, true);
      this.#redecorate();
      return;
    }

    this.#persist(withActiveTab(this.#state, groupKey));
    if (this.#rawSnapshot) {
      this.#rawSnapshot = {
        ...this.#rawSnapshot,
        workspaces: this.#rawSnapshot.workspaces.map((candidate) =>
          workspaceKeyOf(candidate) === groupKey ? { ...candidate, open: true } : candidate,
        ),
      };
      this.#panel.selectTabByKey(groupKey);
      this.#redecorate();
    }
  }

  async #openPortfolioAndQueue(groupKey: string, fallbackTitle?: string): Promise<void> {
    await this.#refresher.maybeRefresh(true)?.catch(() => {});
    if (this.#ended || this.#closing) return;
    const ws = this.#rawSnapshot?.workspaces.find((w) => workspaceKeyOf(w) === groupKey);
    if (!ws || ws.open === false) return;
    if (this.#options.lazy === true) return;
    // L5: opening queues only this portfolio's eligible pins, once.
    const l5mode = this.#rawSnapshot ? this.#snapshotHasL5Pins(this.#rawSnapshot) : (ws.pinned?.length ?? 0) > 0;
    if (l5mode) {
      this.#queueL5Pins([ws]);
    } else if (ws.restorable !== undefined) {
      this.#startRelaunchFile(ws.restorable, groupKey, fallbackTitle ?? ws.title);
    }
  }

  /**
   * NB-15: true while a file entry already relaunches this session (queued
   * or in flight). Row entries name the session through their row; hard
   * entries carry it directly.
   */
  #fileTargetsSession(sessionId: string): boolean {
    const rows = this.#rawSnapshot?.workspaces.flatMap((workspace) => workspace.restorable ?? []) ?? [];
    const keyTargets = (key: string | undefined): boolean => {
      if (key === undefined) return false;
      if (key === sessionId) return true;
      return rows.some((row) => row.key === key && row.relaunch?.name === sessionId);
    };
    if (keyTargets(this.#relaunchInFlight)) return true;
    return this.#relaunchQueue.some(
      (entry) =>
        keyTargets(entry.key) ||
        keyTargets(entry.restorableKey) ||
        keyTargets(entry.pendingSessionId) ||
        keyTargets(entry.pendingName),
    );
  }

  /** Drop the watched display of an entry that settles outside `running`. */
  #dropPendingDisplay(entry: RelaunchEntry): void {
    if (entry.pendingName === undefined && entry.pendingSessionId === undefined) return;
    // NB-13: drop only this entry's own watch. The old conjunction dropped
    // every other watch too (`undefined !== undefined` is false), so one
    // failed relaunch cancelled the initial display and every later switch.
    this.#pendingDisplay = this.#pendingDisplay.filter(
      (pending) =>
        !(entry.pendingName !== undefined && pending.name === entry.pendingName) &&
        !(entry.pendingSessionId !== undefined && pending.sessionId === entry.pendingSessionId),
    );
  }

  /**
   * One call in flight for the whole station, relaunches of the launch file
   * and gestures confounded. The loop never awaits it (r2 `:281`): an entry
   * settles, a typed keystroke is served, then the next entry starts. A
   * failed entry marks its line and lets the next one go.
   */
  #pumpRelaunchFile(): void {
    if (this.#pumpRunning) return;
    this.#pumpRunning = true;
    void (async () => {
      try {
        for (;;) {
          if (this.#ended) return;
          const next = this.#relaunchQueue.shift();
          if (!next) return;
          // A snapshot taken after the entry was queued can withdraw its
          // gesture (refused plan): skip it, never run a stale row.
          if (next.restorableKey !== undefined) {
            const fresh = this.#rawSnapshot?.workspaces
              .flatMap((workspace) => workspace.restorable ?? [])
              .find((row) => row.key === next.restorableKey);
            if (
              fresh?.relaunch === undefined ||
              fresh.cached === true ||
              fresh.reason === "stopped-by-owner"
            ) {
              const refuseCode =
                fresh?.reason === "stopped-by-owner" ? "stopped-by-owner" : "plan-refused";
              this.#relaunchStates.set(next.key, {
                state: refuseCode === "stopped-by-owner" ? "ended" : "failed",
                code: refuseCode,
              });
              this.#emit({ type: "relaunch", key: next.key, phase: "failed", code: refuseCode });
              this.#dropPendingDisplay(next);
              if (!this.#ended) this.#redecorate();
              continue;
            }
          }
          // L5: a snapshot taken after the pin was queued can withdraw its
          // gesture (unpinned, cached, or owner-stopped): skip it and release
          // its generation claim — never run a stale pin.
          if (next.pinnedConvId !== undefined) {
            const freshPin = this.#rawSnapshot?.workspaces
              .flatMap((workspace) => workspace.pinned ?? [])
              .find((pin) => pin.convId === next.pinnedConvId);
            if (
              freshPin?.relaunch === undefined ||
              freshPin.cached === true ||
              freshPin.stoppedByOwner === true
            ) {
              const refuseCode =
                freshPin?.stoppedByOwner === true ? "stopped-by-owner" : "plan-refused";
              this.#relaunchStates.set(next.key, {
                state: refuseCode === "stopped-by-owner" ? "ended" : "failed",
                code: refuseCode,
              });
              this.#emit({ type: "relaunch", key: next.key, phase: "failed", code: refuseCode });
              this.#dropPendingDisplay(next);
              if (next.l5Claim !== undefined) {
                releaseClaimL5(next.l5Claim.h2aRoot, next.l5Claim.key, next.l5Claim.opId);
              }
              if (!this.#ended) this.#redecorate();
              continue;
            }
          }
          const waiter = this.#relaunchWaiters.get(next.key);
          this.#relaunchWaiters.delete(next.key);
          // ARCH.md §1 L3.1: recheck `stopped-by-owner` under the registry lock
          // immediately before any PTY launch (overrides even P0).
          const targetConvId =
            extractResumedConvIdFromArgv(next.args) ??
            (next.key.startsWith("pinned:") ? next.key.slice("pinned:".length) : undefined);
          const ownerStopGate = this.#checkOwnerStopUnderLockIfLive({
            ...(targetConvId !== undefined ? { convId: targetConvId } : {}),
            ...(next.pendingName !== undefined ? { managedName: next.pendingName } : {}),
          });
          if (!ownerStopGate.ok) {
            this.#relaunchStates.set(next.key, {
              state: ownerStopGate.code === "stopped-by-owner" ? "ended" : "failed",
              code: ownerStopGate.code,
            });
            this.#emit({
              type: "relaunch",
              key: next.key,
              phase: "failed",
              code: ownerStopGate.code,
            });
            this.#dropPendingDisplay(next);
            if (next.l5Claim !== undefined) {
              releaseClaimL5(next.l5Claim.h2aRoot, next.l5Claim.key, next.l5Claim.opId);
            }
            if (!this.#ended) this.#redecorate();
            waiter?.({ ok: false, code: ownerStopGate.code, stdout: "", stderr: "" });
            continue;
          }
          // NB-16: the guard is re-read when the entry reaches the head of
          // the file. A refusal fails the entry with its code before any
          // port call; the waiter maps it to its card below.
          if (next.beforeRun !== undefined) {
            let gate: { ok: true } | { ok: false; code: string };
            try {
              gate = await next.beforeRun();
            } catch {
              gate = { ok: false, code: "spawn-error" };
            }
            if (!gate.ok) {
              if (gate.code === "active-elsewhere") {
                this.#relaunchStates.set(next.key, { state: "deferred", code: gate.code });
              } else {
                this.#relaunchStates.set(next.key, { state: "failed", code: gate.code });
              }
              this.#emit({ type: "relaunch", key: next.key, phase: "failed", code: gate.code });
              this.#dropPendingDisplay(next);
              if (next.l5Claim !== undefined) {
                releaseClaimL5(next.l5Claim.h2aRoot, next.l5Claim.key, next.l5Claim.opId);
              }
              if (!this.#ended) this.#redecorate();
              waiter?.({ ok: false, code: gate.code, stdout: "", stderr: "" });
              continue;
            }
          }
          this.#relaunchInFlight = next.key;
          this.#relaunchStates.set(next.key, {
            state: "launching",
            startedAt: this.#runtime.now(),
          });
          this.#relaunchProgressPaintedAt = this.#runtime.now();
          this.#emit({ type: "relaunch", key: next.key, phase: "started" });
          if (!this.#ended) this.#redecorate();
          const result = await this.#execRelaunch(next);
          this.#relaunchInFlight = undefined;
          if (result.ok) {
            this.#relaunchStates.set(next.key, { state: "ended" });
            this.#emit({ type: "relaunch", key: next.key, phase: "done" });
            // L5: a successful exec keeps its generation claim until the pin
            // is observed live (released in #applySnapshot).
            if (next.l5Claim !== undefined && next.pinnedConvId !== undefined) {
              this.#l5KeptClaims.set(next.pinnedConvId, next.l5Claim);
            }
            if (next.key.startsWith("pinned:") && !this.#ended) {
              await this.#refresher.maybeRefresh(true)?.catch(() => {});
            }
          } else {
            this.#relaunchStates.set(next.key, { state: "failed", code: result.code });
            this.#emit({ type: "relaunch", key: next.key, phase: "failed", code: result.code });
            // L5: a failed exec releases its generation claim so a later
            // refresh (or a peer after TTL) may retry.
            if (next.l5Claim !== undefined) {
              releaseClaimL5(next.l5Claim.h2aRoot, next.l5Claim.key, next.l5Claim.opId);
            }
            // A failed relaunch never switches later to a same-named session.
            this.#dropPendingDisplay(next);
            if (result.code === "timeout" || result.code === "spawn-error") {
              // Uncertain issue (r4 §5): re-read the effect before any
              // repetition, then let gestures decide on the fresh snapshot.
              this.#uncertainSince = this.#runtime.now();
              await this.#refresher.maybeRefresh(true)?.catch(() => {});
            }
          }
          waiter?.(result);
          if (!this.#ended) {
            this.#redecorate();
            await this.#maybePendingDisplay();
          }
          await this.#runtime.delay(0);
        }
      } finally {
        this.#pumpRunning = false;
      }
    })().catch(() => {
      this.#pumpRunning = false;
    });
  }

  /** Switch to a watched relaunch target at its first running observation. */
  async #maybePendingDisplay(): Promise<void> {
    if (this.#ended || this.#transcript || !this.#inventory) return;
    const remaining: Array<{ sessionId?: string; name?: string; onlyIfIdle: boolean }> = [];
    for (const pending of this.#pendingDisplay) {
      const id = pending.sessionId ?? pending.name;
      const target =
        id !== undefined
          ? this.#inventory.sessions.find(
              (session) => session.id === id && session.status === "running",
            )
          : undefined;
      if (!target) {
        remaining.push(pending);
        continue;
      }
      if (pending.onlyIfIdle) {
        if (this.#displayed !== undefined || this.#humanActivatedLine || this.#launchAutoShown) {
          remaining.push(pending);
          continue;
        }
        this.#launchAutoShown = true;
      }
      // B-9: every automatic switch goes through the loop. The request is
      // posed here and consumed there, never applied around the loop, so a
      // human gesture and two pendings can never drive two overlapping
      // switches. A human request wins; the automatic one is re-offered
      // when the loop takes it. Nothing here touches the live view: a hard
      // relaunch under the displayed session is taken by the full switch,
      // which leaves the old view through the t3 protocol (B-3).
      if (this.#request !== undefined) {
        remaining.push(pending);
        continue;
      }
      // Inventory may lag the relaunch refresh: posing the request against the
      // incarnation the live view already holds would consume the pending.
      const live = this.#liveView();
      if (live?.sessionId === target.id && live.active !== undefined &&
        live.active.lease.incarnation === target.incarnation && live.active.lease.generation === target.generation) {
        remaining.push(pending);
        continue;
      }
      const epoch = this.#beginActivation();
      this.#request = { type: "activate", sessionId: target.id, takeover: false, epoch };
      this.#wakeLoop();
    }
    this.#pendingDisplay = remaining;
  }

  // --- input ----------------------------------------------------------------

  #inputContext() {
    const view = this.#transcript ? undefined : this.#liveView();
    return {
      readOnlyMain: this.#transcript !== undefined,
      cliMouseEnabled: view?.modes.isMouseTrackingEnabled() ?? false,
      cliMouseMode: view?.modes.mouseTrackingMode() ?? null,
      cliMouseEncoding: view?.modes.mouseEncoding() ?? ("x10" as const),
      bracketedPasteEnabled: this.#transcript !== undefined || (view?.modes.isBracketedPasteEnabled() ?? false),
      kittyKeyboardEnabled: view?.modes.isKittyKeyboardEnabled() ?? false,
      statusBarActive: this.#bar?.isActive() ?? false,
      localMain: this.#history !== undefined,
      sessionLinkAt: (row: number, col: number): boolean =>
        this.#transcript === undefined && this.#history === undefined && this.#bar?.linkAt?.({ row, col }) !== undefined,
    };
  }

  /** Last focus state the outer terminal reported (mode 1004). */
  #observeOuterFocus(chunk: Buffer): void {
    for (let i = chunk.indexOf(0x1b); i >= 0 && i + 2 < chunk.length; i = chunk.indexOf(0x1b, i + 1)) {
      if (chunk[i + 1] !== 0x5b) continue;
      if (chunk[i + 2] === 0x49) this.#outerFocus = "gained";
      else if (chunk[i + 2] === 0x4f) this.#outerFocus = "lost";
    }
  }

  /** Longest trailing prefix of `SENTINEL_REPLY_BYTES` at the end of `data`. */
  #trailingSentinelReplyPrefix(data: Buffer): Buffer {
    let keep = Math.min(data.length, SENTINEL_REPLY_BYTES.length - 1);
    while (
      keep > 0 &&
      !SENTINEL_REPLY_BYTES.subarray(0, keep).equals(data.subarray(data.length - keep))
    ) {
      keep -= 1;
    }
    return keep > 0 ? Buffer.from(data.subarray(data.length - keep)) : Buffer.alloc(0);
  }

  /** A late sentinel reply is swallowed, even split across chunks (S1.5). */
  #swallowLateSentinel(chunk: Buffer): Buffer {
    const stale = this.#lateTailStaleBytes?.() ?? 0;
    let data = this.#lateTail.length > 0 ? Buffer.concat([this.#lateTail, chunk]) : chunk;
    const window = data;
    this.#lateTail = Buffer.alloc(0);
    this.#lateTailStaleBytes = undefined;
    if (stale > 0 && !SENTINEL_REPLY_BYTES.subarray(0, data.length).equals(data.subarray(0, SENTINEL_REPLY_BYTES.length))) {
      this.#dropDuringActivation(stale);
      data = data.subarray(stale);
    }
    while (this.#lateSentinels > 0) {
      const at = data.indexOf(SENTINEL_REPLY_BYTES);
      if (at < 0) break;
      data = Buffer.concat([data.subarray(0, at), data.subarray(at + SENTINEL_REPLY_BYTES.length)]);
      this.#lateSentinels -= 1;
      this.#emit({ type: "sentinel", outcome: "late-swallowed" });
    }
    if (this.#lateSentinels === 0) return data;
    // Hold back a trailing prefix of the reply: the next chunk may complete it.
    const prefix = this.#trailingSentinelReplyPrefix(data);
    if (prefix.length === 0) return data;
    this.#lateTail = prefix;
    const carriedStale = data === window && prefix.length === data.length ? stale : 0;
    const epoch = this.#activationEpoch, interaction = this.#interactionEpoch, duringActivation = this.#activationInFlight;
    const guard = () => duringActivation || epoch !== this.#activationEpoch || interaction !== this.#interactionEpoch
      ? prefix.length : carriedStale;
    this.#lateTailStaleBytes = guard;
    void this.#runtime.delay(LATE_TAIL_FLUSH_MS).then(() => {
      if (this.#lateTail !== prefix) return;
      this.#lateTail = Buffer.alloc(0);
      this.#lateTailStaleBytes = undefined;
      if (this.#ended) return;
      const dropped = guard();
      this.#dropDuringActivation(dropped);
      if (this.#gate === "open" && dropped < prefix.length) this.#dispatch(prefix.subarray(dropped));
    });
    return data.subarray(0, data.length - prefix.length);
  }

  /**
   * Drop everything up to and including the sentinel reply (#793: zero
   * activation capacity). `userDropped` separates user bytes from the reply.
   */
  #consumeSentinelChunk(chunk: Buffer): { matched: boolean; tail: Buffer; droppedBytes: number; userDropped: boolean } {
    const carryLen = this.#sentinelCarry.length;
    const window = carryLen > 0 ? Buffer.concat([this.#sentinelCarry, chunk]) : chunk;
    const at = window.indexOf(SENTINEL_REPLY_BYTES);
    if (at >= 0) {
      const consumed = at + SENTINEL_REPLY_BYTES.length;
      const tail = Buffer.from(window.subarray(consumed));
      this.#sentinelCarry = Buffer.alloc(0);
      return { matched: true, tail, droppedBytes: Math.max(0, consumed - carryLen), userDropped: at > carryLen || tail.length > 0 };
    }
    const carry = this.#trailingSentinelReplyPrefix(window);
    this.#sentinelCarry = carry;
    return { matched: false, tail: Buffer.alloc(0), droppedBytes: chunk.length, userDropped: window.length - carry.length > carryLen };
  }

  #onInput = (value: Buffer | string): void => {
    let chunk: Buffer = Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value);
    // The detach byte closes the station from any state, transitions included.
    if (chunk.includes(DETACH_BYTE)) {
      this.#end("detach");
      return;
    }
    this.#observeOuterFocus(chunk);
    if (this.#sentinelWaiter) {
      // Everything up to and including the sentinel reply is dropped, and so
      // is the tail behind it: it arrived during activation (#793).
      const { matched, tail, droppedBytes, userDropped } = this.#consumeSentinelChunk(chunk);
      const dropped = droppedBytes + tail.length;
      if (dropped > 0) {
        this.#emit({ type: "input-dropped", bytes: dropped, reason: "transition" });
      }
      if (userDropped) this.#activationDropped = true;
      if (matched) {
        const waiter = this.#sentinelWaiter;
        this.#sentinelWaiter = undefined;
        waiter();
      }
      return;
    }
    if (this.#lateSentinels > 0 || this.#lateTail.length > 0) {
      chunk = this.#swallowLateSentinel(chunk);
      if (chunk.length === 0) return;
    }
    if (this.#gate === "frozen") {
      this.#dropDuringActivation(chunk.length);
      return;
    }
    this.#dispatch(chunk);
  };

  #dispatch(chunk: Buffer): void {
    // Fresh input after settlement makes the retained discarded notice obsolete.
    if (this.#discardedStatusText !== undefined && this.#discardedStatusText === this.#statusText) {
      this.#discardedStatusText = undefined;
      this.#statusText = undefined;
      this.#panel.setPortfolioWriteError(undefined);
      this.#panel.paint();
    }
    if (this.#history !== undefined) {
      const rest = this.#historyInput(chunk);
      if (rest.length === 0) return;
      chunk = rest;
    }
    if (this.#launch !== undefined && this.#launchInput(chunk)) return;
    if (!this.#transcript && this.#history === undefined && this.#launch === undefined && !this.#panel.hasPanelFocus()) {
      const view = this.#liveView();
      // PgUp opens the history in the pane while the session shows its normal
      // screen; a full-screen application keeps its PgUp.
      if (
        view !== undefined &&
        view.active !== undefined &&
        !view.modes.isAlternateScreen() &&
        opensHistoryViewport(chunk.toString("latin1"), false)
      ) {
        const rows = view.statusBar.childRows() ?? this.#stdout.rows ?? 24;
        this.#openHistory(Math.max(1, rows - 2));
        return;
      }
    }
    this.#dispatchPanelInput(chunk);
  }

  #dispatchPanelInput(chunk: Buffer): void {
    const handled = this.#panel.handleInputBytes(chunk, this.#inputContext());
    this.#pendingEscapeAt = this.#panel.hasPendingEscape() ? this.#runtime.now() : undefined;
    this.#applyPanelResult(handled);
  }

  #applyPanelResult(handled: RightPanelHandleResult): void {
    const wasReadOnly = this.#transcript !== undefined;
    for (const action of handled.actions) {
      if (action.type === "detach") {
        this.#end("detach");
        return;
      }
      if (action.type === "toggle") {
        this.#bar?.onRightPanelGeometryChange();
        this.#liveView()?.sendChildResize();
        this.#refreshTranscript(true);
        if (this.#history) this.#moveHistory(this.#history);
      } else if (action.type === "open-chat") {
        let pane = this.#chats.get(action.cwd);
        if (!pane?.hasTurn()) {
          const env = this.#options.panel?.env ?? process.env;
          pane = openSessionChat(action.cwd, env, () => this.#panel.paint(), () => this.#panel.setOverlay(undefined), wrapText);
          this.#chats.set(action.cwd, pane);
        }
        this.#panel.setOverlay(pane);
        pane.resume();
      } else if (action.type === "close-transcript") {
        this.#closeTranscript();
      } else if (action.type === "transcript-page") {
        this.#scrollTranscript((action.up ? 1 : -1) * (this.#transcript?.pageSize ?? 1));
      } else if (action.type === "cli-wheel") {
        if (this.#transcript) {
          this.#scrollTranscript(action.up ? HISTORY_WHEEL_LINES : -HISTORY_WHEEL_LINES);
          continue;
        }
        // Subject 2: the wheel over a session that does not read the mouse
        // opens its history in the pane.
        const view = this.#liveView();
        if (action.up && view !== undefined && !view.modes.isAlternateScreen()) {
          this.#openHistory(HISTORY_WHEEL_LINES + 1);
        }
      } else if (action.type === "activate-session") {
        if (action.sessionId !== undefined) this.#requestActivation(action.sessionId, false);
      } else if (action.type === "select-tab") {
        const selectedWs = this.#rawSnapshot?.workspaces[action.index];
        if (selectedWs !== undefined) {
          const wKey = workspaceKeyOf(selectedWs);
          this.#prioritizePortfolioHydration(wKey);
          this.#persist(withActiveTab(this.#state, wKey));
          // Each tab remembers its last displayed session (r2 §2.3, ARCH.md §1 L1.1).
          const remembered = rememberedSessionForGroup(this.#state, wKey, selectedWs.title);
          if (remembered !== undefined) this.#panel.selectSessionById(remembered);
        }
      } else if (action.type === "activate-extra-row") {
        this.#humanActivatedLine = true;
        this.#activateExtraRow(action.sessionId, action.rowId);
      } else if (action.type === "session-select") {
        this.#sessionSelect(action.phase, { row: action.row, col: action.col }, action.ctrl === true);
      } else if (action.type === "session-link") {
        // Ctrl+click on a link of a session that reads the mouse.
        if (this.#liveView() && this.#history === undefined) {
          this.#openSessionLink({ row: action.row, col: action.col });
        }
      } else if (action.type === "session-paste") {
        void this.#sessionPaste();
      } else if (action.type === "resize-bottom") {
        if (action.commit) this.#persistBottomPercent(action.percent);
      } else if (action.type === "resize-panel") {
        // A drag preview moves the panel only; the session follows once, at
        // the release. The width chosen by hand is remembered (inc5-4 B).
        if (action.commit === false) continue;
        this.#persistPanelWidth(action.width);
        this.#bar?.onRightPanelGeometryChange();
        this.#liveView()?.sendChildResize();
        this.#panel.paint();
        this.#refreshTranscript(true);
        if (this.#history) this.#moveHistory(this.#history);
      } else if (
        action.type === "toggle-restorable-expander" ||
        action.type === "toggle-restorable-archive" ||
        action.type === "toggle-delegated-expander" ||
        action.type === "toggle-workspace" ||
        action.type === "select-workspace" ||
        action.type === "select-delegated-child" ||
        action.type === "select-view" ||
        action.type === "toggle-track-closed" ||
        action.type === "select-session"
      ) {
        // Panel-internal read-only toggles and selections: ZERO acquisitions and ZERO launches.
      } else if (action.type === "toggle-portfolio") {
        this.#humanActivatedLine = true;
        if (action.open) {
          const matchedWs = this.#rawSnapshot?.workspaces.find((w) =>
            action.groupKey !== undefined
              ? workspaceKeyOf(w) === action.groupKey
              : w.title === action.tab,
          );
          this.#prioritizePortfolioHydration(
            matchedWs ? workspaceKeyOf(matchedWs) : action.groupKey,
          );
        }
        this.#togglePortfolio(action.tab, action.open, action.groupKey);
      } else if (action.type === "activate-pinned-session") {
        this.#humanActivatedLine = true;
        this.#prioritizePortfolioHydration(action.groupKey);
        this.#activatePinnedSession(
          action.tab,
          action.convId,
          action.label,
          action.sessionId,
          action.groupKey,
        );
      } else if (action.type === "activate-delegated-child") {
        this.#humanActivatedLine = true;
        this.#activateDelegatedChild(action.parentSessionId, action.childId, action.sessionId);
      } else if (action.type === "activate-restorable-row") {
        this.#humanActivatedLine = true;
        this.#relaunchFromRow(action.key);
      } else if (action.type === "open-link" || action.type === "activate-decision") {
        const rows = this.#rawSnapshot?.decisions ?? [];
        this.#runDecision(action.type === "open-link"
          ? rows.find((row) => row.dossierLink === action.target) ?? { dossierLink: action.target }
          : rows.find((row) => row.id === action.decisionId) ?? {});
      }
    }
    for (const mouse of handled.forwardedMouse ?? []) {
      if (mouse.wheel || mouse.motion) continue;
      this.#heldPress = mouse.release
        ? undefined
        : { button: mouse.button, x: mouse.x, y: mouse.y, mode: mouse.mode, encoding: mouse.encoding };
    }
    if (!wasReadOnly && handled.forwardBytes && handled.forwardBytes.length > 0) {
      this.#forwardToSession(handled.forwardBytes);
    }
  }

  // --- session zone: selection and paste (copy fix) -------------------------

  /** Keys for the session: a keystroke clears a pane selection first. */
  #forwardToSession(bytes: Buffer): void {
    if (!isOnlyFocusReports(bytes)) this.#clearSessionSelection();
    this.#toChild(bytes);
  }

  #sessionSelect(phase: "start" | "extend" | "end", point: SessionPoint, ctrl = false): void {
    const bar = this.#bar;
    // An open history viewport is what the bar mirrors: its frozen lines are
    // selected like the live screen, without its footer.
    const transcript = this.#transcript;
    if (!transcript && (!this.#liveView() || !bar?.setSessionSelection)) return;
    if (this.#history !== undefined) {
      const { viewRows } = this.#historyGeometry(this.#history.view);
      point = { row: Math.min(point.row, viewRows - 1), col: point.col };
    }
    if (phase === "start") {
      this.#clearSessionSelection();
      this.#selection = { sel: { anchor: point, head: point }, moved: false, ctrl, dragging: true };
      return;
    }
    const current = this.#selection;
    if (!current) return;
    const sel: SessionSelection = { anchor: current.sel.anchor, head: point };
    const moved = current.moved || point.row !== sel.anchor.row || point.col !== sel.anchor.col;
    this.#selection = { sel, moved, ctrl: current.ctrl, dragging: phase !== "end" };
    if (!moved) {
      if (phase === "end") {
        this.#selection = undefined;
        // Ctrl+click without a drag: the link under the cell opens.
        if (current.ctrl && !transcript) this.#openSessionLink(point);
      }
      return;
    }
    if (transcript) transcript.paintSelection(sel);
    else {
      const frame = bar?.setSessionSelection?.(sel);
      if (frame) this.#stdout.write(frame);
    }
    if (phase !== "end") return;
    const text = (transcript ? transcript.copy(sel) : bar?.selectionText?.(sel)) ?? "";
    if (text.length === 0) return;
    this.#lastCopied = text;
    this.#stdout.write(osc52CopySequence(text));
    try {
      this.#runtime.copyToClipboard?.(text);
    } catch {
      /* OSC 52 was written; a missing local tool changes nothing else */
    }
  }

  /**
   * Ctrl+click on a link of the session zone: its URL (OSC 8 target, else a
   * plain URL of the line, wrapped rows joined) goes to the opener. Nothing
   * reaches the session.
   */
  #openSessionLink(point: SessionPoint): void {
    const history = this.#history;
    const url = this.#bar?.linkAt?.(point, history && {
      uncertainEndColumn: (row) => history.uncertainLineEnd?.[row],
      onCut: () => {
        history.linkMayBeCut = true;
        this.#renderHistory(history);
      },
    });
    if (url === undefined) return;
    let opened = false;
    try {
      opened = this.#runtime.openLink?.(url) ?? false;
    } catch {
      opened = false;
    }
    this.#emit({ type: "link", outcome: opened ? "opened" : "refused" });
  }

  #clearSessionSelection(): void {
    if (!this.#selection) return;
    this.#selection = undefined;
    if (this.#transcript) {
      this.#transcript.paintSelection();
      return;
    }
    const frame = this.#bar?.setSessionSelection?.(undefined) ?? "";
    if (frame) this.#stdout.write(frame);
  }

  /** Middle click in the session zone: paste the primary selection. */
  async #sessionPaste(): Promise<void> {
    if (this.#transcript) return;
    let text: string | undefined;
    try {
      text = await this.#runtime.readPrimarySelection?.();
    } catch {
      text = undefined;
    }
    if (text === undefined || text.length === 0) text = this.#lastCopied;
    const view = this.#liveView();
    if (!view || text.length === 0) return;
    this.#clearSessionSelection();
    // A pasted end marker would close the paste early: it is dropped.
    const clean = text.replace(/\x1b\[20[01]~/g, "");
    const data = view.modes.isBracketedPasteEnabled() ? `\x1b[200~${clean}\x1b[201~` : clean;
    this.#toChild(Buffer.from(data, "utf8"));
  }

  #toChild(bytes: Buffer): void {
    if (this.#transcript) return;
    const view = this.#liveView();
    if (!view) {
      this.#emit({ type: "input-dropped", bytes: bytes.length, reason: "no-session" });
      return;
    }
    if (this.#inputClosedUntilReconnect) {
      this.#emit({ type: "input-dropped", bytes: bytes.length, reason: "closed" });
      return;
    }
    if (view.enqueueInput(bytes, ATTACH_PENDING_INPUT_MAX_BYTES)) {
      // The echo is read as soon as it lands, not after the idle pause (#796).
      // One early read only: the host counts reads before it answers a cursor
      // query itself. A reconnection keeps its own delay.
      if (view.active !== undefined && !isOnlyFocusReports(bytes) && !isMouseMotion(bytes)) {
        this.#echoRead = true;
        this.#idlePollMs = IDLE_POLL_MIN_MS;
        this.#wakeLoop();
      }
      return;
    }
    // Queue saturated during a reconnection: purge with a notice; the input
    // reopens once the session is reacquired (never a silent detach).
    const dropped = view.purgePendingInput() + bytes.length;
    this.#inputClosedUntilReconnect = true;
    this.#emit({ type: "input-purged", bytes: dropped, reason: "queue-full" });
    this.#notice("station.notice.inputPurged");
    this.#logCrash({ event: "refusal", sessionId: view.sessionId, reason: "input-buffer-full" });
  }

  #notice(key: string, vars: Readonly<Record<string, string | number>> = {}): void {
    this.#emit({ type: "notice", key });
    if (this.#panel.isOpen()) {
      this.#showCard([this.#t(key, vars)], this.#t("station.card.dismiss"));
    }
  }

  #flushPanelEscape(): void {
    const history = this.#history;
    const historyEscapeAt = history?.pendingEscapeAt;
    if (history?.pendingInput && historyEscapeAt !== undefined && this.#runtime.now() - historyEscapeAt >= PANEL_ESCAPE_FLUSH_MS) {
      const pending = history.pendingInput;
      history.pendingInput = undefined;
      history.pendingEscapeAt = undefined;
      if (this.#panel.hasPanelFocus()) {
        this.#dispatchPanelInput(pending);
      } else {
        this.#closeHistory();
        const tail = pending[1] === 0x1b ? pending.subarray(1) : pending;
        if (pending.length > 1) this.#dispatchPanelInput(tail);
      }
      this.#pendingEscapeAt = undefined;
      this.#applyPanelResult(this.#panel.flushPending(this.#inputContext()));
    }
    if (
      this.#pendingEscapeAt === undefined ||
      this.#runtime.now() - this.#pendingEscapeAt < PANEL_ESCAPE_FLUSH_MS
    ) {
      return;
    }
    this.#pendingEscapeAt = undefined;
    this.#applyPanelResult(this.#panel.flushPending(this.#inputContext()));
  }

  // --- cards and gestures -----------------------------------------------------

  #showCard(text: readonly string[], prompt: string, onConfirm?: () => void): void {
    // #793: input received before this presentation must never confirm it.
    this.#interactionEpoch += 1;
    this.#recoveryView = undefined;
    this.#panel.setOverlay(
      new StationCardOverlay({
        text,
        prompt,
        onConfirm,
        onClose: () => this.#panel.setOverlay(undefined),
      }),
    );
  }

  #refusalText(
    sessionId: string,
    reason: StationRefusalReason,
    state?: NativeTerminalSessionState,
  ): string {
    const session = this.#sessionLabel(sessionId);
    switch (reason) {
      case "controlled-elsewhere": {
        const holder = state?.controller;
        return holder
          ? this.#t("station.card.controlledElsewhere", {
              session,
              pid: holder.pid ?? "unknown",
              tty: holder.tty,
              since: holder.since,
            })
          : this.#t("station.card.controlledUnknown", { session });
      }
      case "ended":
        return this.#endedText(session, state);
      case "absent":
        return this.#t("station.card.absent", { session });
      case "unknown-view":
        return this.#t("station.card.unknownView", { session });
      case "ambiguous-owner":
        return this.#t("station.card.ambiguousOwner", { session });
      case "host-silent":
        return this.#t("station.card.hostSilent", { session });
      case "input-in-flight":
        return this.#t("station.card.inputInFlight", {
          session,
          current: this.#displayed?.label ?? "",
        });
    }
  }

  #endedText(session: string, state?: NativeTerminalSessionState): string {
    if (state?.stopSignal) return this.#t("station.card.stopped", { session, signal: state.stopSignal });
    const code = state?.exit?.exitCode;
    return typeof code === "number"
      ? this.#t("station.card.ended", { session, code })
      : this.#t("station.card.endedUnknown", { session });
  }

  /** A switch that is refused leaves the station exactly where it was. */
  #refuse(
    sessionId: string,
    reason: StationRefusalReason,
    state?: NativeTerminalSessionState,
  ): "refused" {
    const text = this.#refusalText(sessionId, reason, state);
    this.#emit({ type: "switch-refused", sessionId, reason });
    // At launch the station tries its candidates one after the other: a
    // session held elsewhere is simply not displayed, without a card each.
    if (this.#quietRefusals) return "refused";
    this.#emit({ type: "card", kind: reason, sessionId, text });
    if (reason === "controlled-elsewhere") {
      // I5: taking a session held elsewhere needs an explicit, confirmed gesture.
      this.#showCard([text], this.#t("station.card.takeoverConfirm"), () =>
        this.#requestActivation(sessionId, true),
      );
    } else {
      this.#showCard([text], this.#t("station.card.dismiss"));
    }
    if (reason === "absent" || reason === "ended") void this.#refresher.maybeRefresh(true);
    return "refused";
  }

  #activateExtraRow(sessionId: string, rowId: string): void {
    const session = this.#sessionLabel(sessionId);
    const confirm = (key: string, run: () => Promise<void>): void =>
      this.#showCard([this.#t(key, { session })], this.#t("station.confirm.prompt"), () => {
        void run().catch(() => {});
      });
    if (rowId === "guard-release") confirm("station.confirm.guardRelease", () => this.#releaseGuard(sessionId));
    else if (rowId === "guard-keep") confirm("station.confirm.guardKeep", () => this.#keepGuard(sessionId));
    else if (rowId === "pin-set") confirm("station.confirm.pinSet", () => this.#setManualPin(sessionId, true));
    else if (rowId === "pin-remove") confirm("station.confirm.pinRemove", () => this.#setManualPin(sessionId, false));
    else if (rowId === "pane-stop") void this.#confirmPaneStop(sessionId).catch(() => {});
    else if (rowId === "respawn-in-place") void this.#confirmRespawnInPlace(sessionId).catch(() => {});
    else if (rowId.startsWith("draft:")) void this.#openRecoveryView(sessionId, rowId).catch(() => {});
  }

  async #confirmPaneStop(id: string): Promise<void> {
    if (!livePaneStopRow(this.#rawSnapshot, id) || this.#paneStops.has(id)) {
      return;
    }
    const owner = await this.#resolveOwner(id, true);
    if (this.#ended || !this.#inventory?.complete || owner.state !== "found") {
      return;
    }
    const { session, socketPath } = owner;
    const fence = paneStopFence(session);
    if (!fence || !this.#paneOwnsStopTarget(session) || !hasPaneStopPort(this.#links.get(socketPath)?.client)) {
      return;
    }
    const key = session.applicationFacet === "shell" ? "station.stop.confirmShell" : "station.stop.confirm";
    const text = this.#t(key, { session: id, pid: session.pid, group: session.foregroundProcessGroup ?? "" });
    this.#showCard([text], this.#t("station.confirm.prompt"), () => {
      void this.#stopPaneSession(fence, socketPath).catch(() => {});
    });
  }

  #paneOwnsStopTarget(session: NativeTerminalSessionState): boolean {
    const active = this.#liveView()?.active?.lease;
    const lease = active?.id === session.id ? active : this.#guards.get(session.id)?.lease;
    return !session.controlled || (lease?.id === session.id && lease.epoch === session.controllerEpoch &&
      lease.incarnation === session.incarnation && lease.generation === session.generation);
  }

  async #stopPaneSession(fence: NativePaneStopFence, socketPath: string): Promise<void> {
    const { id } = fence;
    if (this.#ended || this.#paneStops.has(id)) {
      return;
    }
    this.#paneStops.add(id);
    this.#redecorate();
    let outcome = "refused";
    try {
      const previous = this.#refresher.getSnapshot();
      const photo = await this.#refresher.maybeRefresh(true);
      const row = photo === previous ? undefined : livePaneStopRow(photo, id);
      if (row === undefined) throw new Error("managed session row changed before pane stop");
      const fresh = await this.#resolveOwner(id, true);
      const client = this.#links.get(socketPath)?.client;
      if (this.#ended || !this.#inventory?.complete || fresh.state !== "found" || fresh.socketPath !== socketPath ||
        !this.#paneOwnsStopTarget(fresh.session) || !hasPaneStopPort(client)) {
        throw new Error("terminal owner changed before pane stop");
      }
      const opts = this.#options.panel?.snapshotOptions;
      const path = opts?.registryPath ?? resolveRegistryPath();
      const registry = loadRegistry(path);
      const slug = parseManagedSessionName(id)!.slug;
      if (registry.state !== "ok" || registry.unreadable.some((e) => e.id === id || e.id === slug ||
        e.tmuxSession === id)) {
        throw new Error("managed session registry is unreadable");
      }
      const { resolveStopTargetMetadata } = await import("../index.js");
      const meta = await resolveStopTargetMetadata({
        resolution: { state: "recorded", kind: "local-native", name: id },
        first: id,
        targetSlug: slug,
        entries: registry.entries,
        ...(opts?.home !== undefined ? { home: opts.home } : {}),
        probes: { nativeSessionPid: async () => fresh.session.pid },
      });
      if (this.#ended) {
        return;
      }
      const result = await stopNativePaneSession(client, fence, {
        id: meta.matchedRow?.id ?? slug,
        ...(meta.convId !== undefined ? { convId: meta.convId } : {}),
        ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
      }, {
        path,
        ...(row?.resumeConversationVerified === true && row.convId !== undefined ? { bindingConvId: row.convId } : {}),
      });
      outcome = result.state;
      if (result.detail !== undefined) {
        this.#showCard([this.#t("station.stop.unverified", { session: id })], this.#t("station.card.dismiss"));
      }
    } catch (error) {
      const code = error instanceof Error ? singleLine(error.message) : "refused";
      this.#showCard([this.#t("station.stop.refused", { session: id, code })], this.#t("station.card.dismiss"));
    } finally {
      this.#paneStops.delete(id);
      this.#emit({ type: "gesture", gesture: "pane-stop", sessionId: id, outcome });
      this.#redecorate();
      void this.#refresher.maybeRefresh(true);
    }
  }

  /** S2 D1 availability, re-checked at gesture time (never a guessed identifier). */
  #respawnAvailability(
    sessionId: string,
  ):
    | {
        ok: true;
        kind: "shell" | "unknown";
        pid: number;
        group: number | null;
        generation: string;
        incarnation: string;
      }
    | { ok: false; reason: "argv" | "conversation" | "facet" | "state" } {
    const state = this.#inventory?.sessions.find((session) => session.id === sessionId);
    if (!state || state.status !== "running") return { ok: false, reason: "state" };
    const facet = state.applicationFacet;
    if (facet !== "shell" && facet !== undefined && facet !== "unknown") {
      return { ok: false, reason: "facet" };
    }
    const row = this.#rawSnapshot?.workspaces
      .flatMap((workspace) => workspace.sessions)
      .find((candidate) => candidate.id === sessionId);
    if (!row?.tool || !resumeArgvVerified(row.tool)) return { ok: false, reason: "argv" };
    if (row.resumeConversationVerified !== true) return { ok: false, reason: "conversation" };
    return {
      ok: true,
      kind: facet === "shell" ? "shell" : "unknown",
      pid: state.pid,
      group: state.foregroundProcessGroup ?? null,
      generation: state.generation,
      incarnation: state.incarnation,
    };
  }

  /**
   * S2 D1: the refusal is shown alone; the hard relaunch needs its own
   * confirmation card. Arming survives the dismissal of the refusal.
   * NB-4: the arm is bound to the incarnation that refused soft: a moved
   * pid, group, generation or incarnation clears it instead of killing the
   * wrong PTY.
   */
  #refuseSoftThenArm(
    sessionId: string,
    stamp: { pid: number; group: number | null; generation: string; incarnation: string },
  ): void {
    const session = this.#sessionLabel(sessionId);
    this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome: "refused" });
    this.#hardRespawnArmed.set(sessionId, stamp);
    this.#showCard(
      [this.#t("station.respawn.softUnsupported", { session })],
      this.#t("station.card.dismiss"),
    );
  }

  /**
   * S2 D1: confirm naming the process in place (pid, foreground state).
   * NB-4: the card names a fresh read, never the last snapshot: the
   * inventory is re-read before the card is shown.
   */
  async #confirmRespawnInPlace(sessionId: string): Promise<void> {
    await this.#freshInventory().catch(() => {});
    if (this.#ended) return;
    const session = this.#sessionLabel(sessionId);
    const availability = this.#respawnAvailability(sessionId);
    if (!availability.ok) {
      // No port call: argv and conversation name their motif; a facet or
      // state that moved under the gesture shows its machine code as-is.
      if (availability.reason === "argv" || availability.reason === "conversation") {
        const key =
          availability.reason === "argv"
            ? "station.restorable.reason.resumeArgvUnverified"
            : "station.restorable.reason.unresolvedConversation";
        this.#showCard([`${session}: ${this.#t(key)}`], this.#t("station.card.dismiss"));
      } else {
        this.#showCard(
          [`${session}: respawn-unavailable (${availability.reason})`],
          this.#t("station.card.dismiss"),
        );
      }
      return;
    }
    // A refused soft respawn arms this session: the next gesture confirms
    // the hard relaunch on its own card, which names the lost PTY.
    const armed = this.#hardRespawnArmed.get(sessionId);
    if (armed !== undefined) {
      // NB-4: the arm names one incarnation. A move since the arming clears
      // it: the gesture falls back to a fresh soft probe, zero port call.
      if (
        availability.pid !== armed.pid ||
        availability.group !== armed.group ||
        availability.generation !== armed.generation ||
        availability.incarnation !== armed.incarnation
      ) {
        this.#hardRespawnArmed.delete(sessionId);
        this.#showCard(
          [`${session}: respawn-unavailable (moved)`],
          this.#t("station.card.dismiss"),
        );
        return;
      }
      this.#showCard(
        [this.#t("station.confirm.respawnHard", { session })],
        this.#t("station.confirm.prompt"),
        () => {
          this.#hardRespawnArmed.delete(sessionId);
          void this.#respawnHard(sessionId, armed).catch(() => {});
        },
      );
      return;
    }
    const confirmKey =
      availability.kind === "shell" && availability.group !== null
        ? "station.confirm.respawnShell"
        : "station.confirm.respawnUnknown";
    const stamp = {
      pid: availability.pid,
      group: availability.group,
      generation: availability.generation,
      incarnation: availability.incarnation,
    };
    this.#showCard(
      [
        this.#t(confirmKey, {
          session,
          pid: availability.pid,
          group: availability.group ?? "unknown",
        }),
      ],
      this.#t("station.confirm.prompt"),
      () => {
        void this.#respawnInPlace(sessionId, stamp).catch(() => {});
      },
    );
  }

  /**
   * S2 step 6: the D1/D-hard effect waits for a terminal draft state first.
   * A read failure refuses with a named code (zero port call); only a host
   * without the D port carries no draft, so only it passes the guard.
   */
  async #readDraftTerminal(sessionId: string): Promise<boolean> {
    const owner = this.#inventory?.sessions.find((session) => session.id === sessionId);
    if (!owner) throw new Error("owner-gone");
    let link: HostLink;
    try {
      link = await this.#link(owner.socketPath);
    } catch {
      throw new Error("link-failed");
    }
    // A host without the D port carries no draft: the guard passes.
    if (typeof link.client.draftStatus !== "function") return true;
    let statuses: Record<string, StationSessionDraftStatus | undefined>;
    try {
      statuses = (await link.client.draftStatus([sessionId])) as Record<
        string,
        StationSessionDraftStatus | undefined
      >;
    } catch {
      throw new Error("draft-status-unreadable");
    }
    const drafts = statuses[sessionId]?.drafts ?? [];
    return !drafts.some((draft) => draft.draft === "restoring-on-ready");
  }

  async #awaitDraftTerminal(sessionId: string): Promise<boolean> {
    const start = this.#runtime.now();
    for (;;) {
      if (await this.#readDraftTerminal(sessionId)) return true;
      if (this.#runtime.now() - start >= DRAFT_TERMINAL_WAIT_MS) return false;
      await this.#runtime.delay(DRAFT_TERMINAL_POLL_MS);
    }
  }

  /** Read the `h2a restart --json` issue (`h2a.restart.result`). */
  #parseRestartResult(
    stdout: string,
    sessionId: string,
  ): { ok: true; strategy: string } | { ok: false; code: string } {
    let parsed: {
      kind?: unknown;
      ok?: unknown;
      sessions?: Array<{
        id?: unknown;
        name?: unknown;
        restarted?: unknown;
        strategy?: unknown;
        failure?: unknown;
      }>;
    };
    try {
      parsed = JSON.parse(stdout) as typeof parsed;
    } catch {
      return { ok: false, code: "invalid-response" };
    }
    const row = parsed?.sessions?.find(
      (candidate) => candidate.id === sessionId || candidate.name === sessionId,
    );
    if (parsed?.kind !== "h2a.restart.result" || !row) {
      return { ok: false, code: "invalid-response" };
    }
    if (typeof row.failure === "string") return { ok: false, code: row.failure };
    if (parsed.ok !== true || row.restarted !== true || typeof row.strategy !== "string") {
      return { ok: false, code: "unknown" };
    }
    return { ok: true, strategy: row.strategy };
  }

  /**
   * NB-16: guard re-read when a D1 entry reaches the head of the file,
   * before the effect runs. A refusal fails the entry with its code and
   * never reaches the port.
   */
  async #rereadDraftGuard(
    sessionId: string,
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    try {
      return (await this.#readDraftTerminal(sessionId))
        ? { ok: true }
        : { ok: false, code: "restoring-on-ready" };
    } catch (error) {
      return { ok: false, code: error instanceof Error ? singleLine(error.message) : "refused" };
    }
  }

  /**
   * NB-4: the card and Enter are apart in time. Re-read the inventory, then
   * the line, and refuse when it moved (or its argv/conversation lapsed)
   * since the card named it; the move shows a machine code, zero port call.
   * A failed re-read refuses closed too. Returns the fresh stamp, or
   * undefined once the refusal card is shown.
   */
  async #checkRespawnFresh(
    sessionId: string,
    session: string,
    expected: { pid: number; group: number | null; generation: string; incarnation: string },
  ): Promise<
    | {
        ok: true;
        kind: "shell" | "unknown";
        pid: number;
        group: number | null;
        generation: string;
        incarnation: string;
      }
    | undefined
  > {
    try {
      await this.#freshInventory();
    } catch {
      this.#showCard(
        [`${session}: respawn-unavailable (link-failed)`],
        this.#t("station.card.dismiss"),
      );
      this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome: "refused" });
      return undefined;
    }
    if (this.#ended) {
      this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome: "refused" });
      return undefined;
    }
    const fresh = this.#respawnAvailability(sessionId);
    if (!fresh.ok) {
      if (fresh.reason === "argv" || fresh.reason === "conversation") {
        const key =
          fresh.reason === "argv"
            ? "station.restorable.reason.resumeArgvUnverified"
            : "station.restorable.reason.unresolvedConversation";
        this.#showCard([`${session}: ${this.#t(key)}`], this.#t("station.card.dismiss"));
      } else {
        this.#showCard(
          [`${session}: respawn-unavailable (${fresh.reason})`],
          this.#t("station.card.dismiss"),
        );
      }
      this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome: "refused" });
      return undefined;
    }
    const moved =
      fresh.pid !== expected.pid ||
      fresh.group !== expected.group ||
      fresh.generation !== expected.generation ||
      fresh.incarnation !== expected.incarnation;
    if (moved) {
      this.#showCard(
        [`${session}: respawn-unavailable (moved)`],
        this.#t("station.card.dismiss"),
      );
      this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome: "refused" });
      return undefined;
    }
    return fresh;
  }

  /** S2 D1: relaunch in place (soft), then watch or refuse per the issue. */
  async #respawnInPlace(
    sessionId: string,
    expected: { pid: number; group: number | null; generation: string; incarnation: string },
  ): Promise<void> {
    const session = this.#sessionLabel(sessionId);
    let outcome = "done";
    try {
      const owner = await this.#resolveOwner(sessionId, true);
      if (owner.state !== "found") throw new Error(owner.state);
      // The card and Enter are apart in time: re-read the line before any
      // effect. A moved facet, pid, group or incarnation refuses here (NB-4),
      // zero port call.
      const fresh = await this.#checkRespawnFresh(sessionId, session, expected);
      if (!fresh) {
        outcome = "refused";
        return;
      }
      const link = await this.#link(owner.socketPath);
      if (link.softRespawn !== true) {
        this.#refuseSoftThenArm(sessionId, {
          pid: fresh.pid,
          group: fresh.group,
          generation: fresh.generation,
          incarnation: fresh.incarnation,
        });
        return;
      }
      if (!(await this.#awaitDraftTerminal(sessionId))) {
        this.#showCard(
          [this.#t("station.respawn.draftInFlight", { session })],
          this.#t("station.card.dismiss"),
        );
        outcome = "refused";
        this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome });
        return;
      }
      // One call in flight for the whole station: the D1 effect files behind
      // the launch file instead of doubling it.
      const result = await this.#enqueueRelaunchAndWait({
        key: sessionId,
        args: ["restart", sessionId, "--soft", "--json"],
        cwd: process.cwd(),
        env: {},
        beforeRun: () => this.#rereadDraftGuard(sessionId),
      });
      // NB-16: the head-of-file refusal lands here, before any port call.
      if (!result.ok && result.code === "restoring-on-ready") {
        this.#showCard(
          [this.#t("station.respawn.draftInFlight", { session })],
          this.#t("station.card.dismiss"),
        );
        outcome = "refused";
        this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome });
        return;
      }
      if (
        !result.ok &&
        (result.code === "owner-gone" ||
          result.code === "link-failed" ||
          result.code === "draft-status-unreadable")
      ) {
        throw new Error(result.code);
      }
      // NB-1: the JSON issue is readable even on `exit-nonzero` (r4 §5): an
      // unsupported soft respawn arms the hard confirmation, not a failure,
      // and any other JSON code wins over the bare exit code.
      // NB-20: the JSON code wins only when it comes from readable JSON.
      // Without readable JSON (`invalid-response`) the port code names the
      // issue: an uncertain `timeout` must stay readable as a timeout.
      // NB-23: `unknown` (readable JSON with no failure and no success)
      // names nothing, so the port code wins exactly like `invalid-response`.
      const parsed = this.#parseRestartResult(result.stdout, sessionId);
      if (!parsed.ok && parsed.code === "host-soft-restart-unsupported") {
        this.#refuseSoftThenArm(sessionId, {
          pid: fresh.pid,
          group: fresh.group,
          generation: fresh.generation,
          incarnation: fresh.incarnation,
        });
        return;
      }
      if (!result.ok) {
        throw new Error(
          !parsed.ok && parsed.code !== "invalid-response" && parsed.code !== "unknown"
            ? parsed.code
            : result.code,
        );
      }
      if (!parsed.ok) throw new Error(parsed.code);
      if (parsed.strategy !== "soft") throw new Error(`strategy: ${parsed.strategy}`);
    } catch (error) {
      outcome = error instanceof Error ? singleLine(error.message) : "refused";
      this.#showCard(
        [this.#t("station.respawn.failed", { session, code: outcome })],
        this.#t("station.card.dismiss"),
      );
    }
    this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome });
    // Soft keeps incarnation, lease and scrollback: no switch, just re-read.
    await this.#refresher.maybeRefresh(true);
    this.#redecorate();
  }

  /** S2 D1 on an old host: hard relaunch after its own confirmation, then switch. */
  async #respawnHard(
    sessionId: string,
    expected: { pid: number; group: number | null; generation: string; incarnation: string },
  ): Promise<void> {
    const session = this.#sessionLabel(sessionId);
    let outcome = "done";
    try {
      // NB-4: the hard card and its Enter are apart in time too: re-read
      // the line before the effect, zero port call on a move.
      const fresh = await this.#checkRespawnFresh(sessionId, session, expected);
      if (!fresh) {
        outcome = "refused";
        return;
      }
      if (!(await this.#awaitDraftTerminal(sessionId))) {
        this.#showCard(
          [this.#t("station.respawn.draftInFlight", { session })],
          this.#t("station.card.dismiss"),
        );
        outcome = "refused";
        this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome });
        return;
      }
      const result = await this.#enqueueRelaunchAndWait({
        key: sessionId,
        args: ["restart", sessionId, "--soft", "--allow-hard", "--json"],
        cwd: process.cwd(),
        env: {},
        pendingSessionId: sessionId,
        beforeRun: () => this.#rereadDraftGuard(sessionId),
      });
      // NB-16: the head-of-file refusal lands here, before any port call.
      if (!result.ok && result.code === "restoring-on-ready") {
        this.#showCard(
          [this.#t("station.respawn.draftInFlight", { session })],
          this.#t("station.card.dismiss"),
        );
        outcome = "refused";
        this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome });
        return;
      }
      if (
        !result.ok &&
        (result.code === "owner-gone" ||
          result.code === "link-failed" ||
          result.code === "draft-status-unreadable")
      ) {
        throw new Error(result.code);
      }
      // NB-1: the JSON issue is read even on `exit-nonzero` (r4 §5), so its
      // code wins over the bare exit code here too. NB-20: only when it
      // comes from readable JSON; otherwise the port code names the issue.
      // NB-23: `unknown` names nothing, so the port code wins for it too.
      const parsed = this.#parseRestartResult(result.stdout, sessionId);
      if (!result.ok) {
        throw new Error(
          !parsed.ok && parsed.code !== "invalid-response" && parsed.code !== "unknown"
            ? parsed.code
            : result.code,
        );
      }
      if (!parsed.ok) throw new Error(parsed.code);
      if (parsed.strategy !== "hard" && parsed.strategy !== "hard-fallback") {
        throw new Error(`strategy: ${parsed.strategy}`);
      }
      // A new incarnation starts: switch at its first running observation.
      this.#pendingDisplay.push({ sessionId, onlyIfIdle: false });
      await this.#refresher.maybeRefresh(true);
      this.#redecorate();
    } catch (error) {
      outcome = error instanceof Error ? singleLine(error.message) : "refused";
      this.#showCard(
        [this.#t("station.respawn.failed", { session, code: outcome })],
        this.#t("station.card.dismiss"),
      );
    }
    this.#emit({ type: "gesture", gesture: "respawn-in-place", sessionId, outcome });
    if (outcome === "done") {
      await this.#refresher.maybeRefresh(true);
      this.#redecorate();
    }
  }

  /**
   * Probe both native hosts (`#resolveOwner`) and external active-writer
   * sources (`tmux` `h2a-*`/`remote-*`/`rc-*`, `~/.claude/sessions/*.json`,
   * `/proc`, `registry.json`) for a single `convId` before queuing any launch.
   */
  async #probeActiveWriterForConvId(
    convId: string,
    candidateNativeName?: string,
  ): Promise<
    | { readonly kind: "native"; readonly sessionId: string }
    | { readonly kind: "external"; readonly writer: ExternalActiveWriter }
    | { readonly kind: "none" }
  > {
    const snapshotOpts = this.#options.panel?.snapshotOptions;
    const home = snapshotOpts?.home ?? homedir();
    const env = snapshotOpts?.env ?? this.#options.panel?.env ?? process.env;
    const registryRead = loadRegistry(snapshotOpts?.registryPath);
    const probes = snapshotOpts?.activeWriterProbes;

    const nativeCandidates: string[] = [];
    let candidateAssignedElsewhere = false;
    if (registryRead.state === "ok") {
      for (const entry of registryRead.entries) {
        if (entry.kind === "remote") continue;
        const managedName =
          entry.tmuxSession ??
          (entry.id.startsWith("h2a-") ? entry.id : localSessionName(entry.id));
        if (entry.convId === convId) {
          if (
            (entry.kind === "local-native" || managedName.startsWith("h2a-")) &&
            !nativeCandidates.includes(managedName)
          ) {
            nativeCandidates.push(managedName);
          }
        } else if (
          candidateNativeName !== undefined &&
          managedName === candidateNativeName &&
          entry.convId !== undefined
        ) {
          candidateAssignedElsewhere = true;
        }
      }
    }
    if (
      candidateNativeName !== undefined &&
      !candidateAssignedElsewhere &&
      !nativeCandidates.includes(candidateNativeName)
    ) {
      nativeCandidates.push(candidateNativeName);
    }

    for (const candidate of nativeCandidates) {
      if (this.#ended) return { kind: "none" };
      const owner = await this.#resolveOwner(candidate);
      if (owner.state === "found" && owner.session.status === "running") {
        return { kind: "native", sessionId: owner.session.id };
      }
      if (owner.state === "ambiguous-owner") {
        return {
          kind: "external",
          writer: { source: "unknown", detail: `hôte natif ambigu (${candidate})` },
        };
      }
      if (owner.state === "unknown") {
        return {
          kind: "external",
          writer: { source: "unknown", detail: `inventaire natif incomplet (${candidate})` },
        };
      }
    }

    if (this.#inventory === undefined) {
      await this.#freshInventory().catch(() => undefined);
    }
    if (this.#inventory !== undefined && !this.#inventory.complete) {
      return {
        kind: "external",
        writer: { source: "unknown", detail: "inventaire natif incomplet" },
      };
    }

    const writers = await collectActiveWriters({
      home,
      env,
      registryRead,
      ...(this.#inventory !== undefined ? { nativeInventory: this.#inventory } : {}),
      convIds: new Set([convId]),
      ...(probes !== undefined ? { probes } : {}),
    });
    const nativeByPid = writers.nativeByConvId.get(convId);
    if (nativeByPid !== undefined) {
      return { kind: "native", sessionId: nativeByPid };
    }
    const external = writers.externalByConvId.get(convId);
    if (external !== undefined) {
      return { kind: "external", writer: external };
    }
    if (!writers.registryKnown) {
      return {
        kind: "external",
        writer: { source: "unknown", detail: "registre illisible" },
      };
    }
    if (!writers.tmuxKnown) {
      return {
        kind: "external",
        writer: {
          source: "unknown",
          detail: `tmux indisponible${writers.tmuxReason ? ` (${writers.tmuxReason})` : ""}`,
        },
      };
    }
    return { kind: "none" };
  }

  /**
   * L2.2 click-time revalidation before attaching a conductor sub-agent
   * (`ARCH.md §1 L2.1 & L2.2`):
   * - Suspended/degraded provenance → refuse with `"provenance indéterminée"`.
   * - Fresh audit check → catch revocations between render and click.
   * - Logical sub-agent (or unattachable non-native child) → read-only info
   *   card (consultable, 0 acquisitions, 0 launches).
   * - Native child → re-verify registry row (`kind === "local-native"`),
   *   fresh unique host + generation + incarnation match, and MCP attestation
   *   (for `mcp:h2a_run`) before calling `#requestActivation`.
   */
  #findDelegatedChild(
    parentSessionId: string,
    childId: string,
  ): { child: RightPanelDelegatedChild | undefined; parentDegraded: boolean; parentReason?: string } {
    for (const ws of this.#rawSnapshot?.workspaces ?? []) {
      for (const s of ws.sessions) {
        if (s.id === parentSessionId) {
          const found = s.delegatedChildren?.find((c) => c.id === childId);
          if (found || s.delegatedDegraded) {
            return {
              child: found,
              parentDegraded: s.delegatedDegraded === true,
              ...(s.delegatedDegradedReason !== undefined
                ? { parentReason: s.delegatedDegradedReason }
                : {}),
            };
          }
        }
      }
      for (const p of ws.pinned ?? []) {
        if (p.sessionId === parentSessionId) {
          const found = p.delegatedChildren?.find((c) => c.id === childId);
          if (found || p.delegatedDegraded) {
            return {
              child: found,
              parentDegraded: p.delegatedDegraded === true,
              ...(p.delegatedDegradedReason !== undefined
                ? { parentReason: p.delegatedDegradedReason }
                : {}),
            };
          }
        }
      }
    }
    return { child: undefined, parentDegraded: false };
  }

  #activateDelegatedChild(
    parentSessionId: string,
    childId: string,
    hintSessionId?: string,
  ): void {
    const { child, parentDegraded, parentReason } = this.#findDelegatedChild(
      parentSessionId,
      childId,
    );
    const version = ++this.#activationVersion;
    if (child?.transcriptTarget) {
      this.#showTranscript(childId, child.transcriptTarget);
      return;
    }
    const epoch = this.#beginActivation();
    void this.#activateDelegatedChildAsync(
      parentSessionId,
      childId,
      child,
      parentDegraded,
      parentReason,
      hintSessionId,
      version,
    ).finally(() => this.#settleActivation(epoch));
  }

  async #activateDelegatedChildAsync(
    parentSessionId: string,
    childId: string,
    child: RightPanelDelegatedChild | undefined,
    parentDegraded: boolean,
    parentReason: string | undefined,
    _hintSessionId: string | undefined,
    version: number,
  ): Promise<void> {
    if (this.#ended) return;
    const label = child?.label ?? childId;

    if (child?.activationSuspended === true || (child === undefined && parentDegraded)) {
      const cardText = `${label}: ${parentReason ?? PROVENANCE_INDETERMINATE_LABEL}`;
      this.#emit({ type: "card", kind: "unknown-view", sessionId: childId, text: cardText });
      this.#showCard([cardText], this.#t("station.card.dismiss"));
      return;
    }

    const snapshotOpts = this.#options.panel?.snapshotOptions;
    const h2aRoot = resolvePanelH2aRoot(
      snapshotOpts?.home ?? homedir(),
      snapshotOpts?.h2aRoot ??
        (snapshotOpts?.env ?? this.#options.panel?.env ?? process.env).H2A_ROOT,
    );

    const idsToCheck = [
      childId,
      ...(child?.nativeBinding?.sessionId && child.nativeBinding.sessionId !== childId
        ? [child.nativeBinding.sessionId]
        : []),
    ];
    const revCheck = await checkSubagentRevocationFresh(
      h2aRoot,
      idsToCheck,
      this.#subagentProjector,
      snapshotOpts?.subagentProjectorOptions,
    );
    if (this.#ended || this.#activationVersion !== version) return;
    if (revCheck.state === "incomplete") {
      const cardText = `${label}: ${revCheck.reason}`;
      this.#emit({ type: "card", kind: "unknown-view", sessionId: childId, text: cardText });
      this.#showCard([cardText], this.#t("station.card.dismiss"));
      void this.#refresher.maybeRefresh(true);
      return;
    }
    if (revCheck.state === "revoked") {
      const cardText = `${label}: sous-agent révoqué (${revCheck.revokedId})`;
      this.#emit({ type: "card", kind: "ended", sessionId: childId, text: cardText });
      this.#showCard([cardText], this.#t("station.card.dismiss"));
      void this.#refresher.maybeRefresh(true);
      return;
    }

    // Logical sub-agent or child without a verified native binding: consultable
    // in read-only mode with ZERO host acquisition and ZERO terminal launch.
    if (!child || child.origin === "h2a-subagent" || child.nativeBinding === undefined) {
      this.#showTranscript(childId, this.#delegatedTranscript(parentSessionId, childId, child));
      return;
    }

    const binding = child.nativeBinding;

    // Re-check registry row before acquiring any native lease.
    const shouldCheckRegistry =
      this.#options.panel?.loadSnapshot === undefined || snapshotOpts?.registryPath !== undefined;
    if (shouldCheckRegistry) {
      const registryRead = loadRegistry(snapshotOpts?.registryPath);
      if (registryRead.state === "unknown") {
        const cardText = `${label}: ${PROVENANCE_INDETERMINATE_LABEL} (registre illisible)`;
        this.#emit({ type: "card", kind: "unknown-view", sessionId: childId, text: cardText });
        this.#showCard([cardText], this.#t("station.card.dismiss"));
        return;
      }
      const regEntry = registryRead.entries.find((e) => e.id === childId);
      if (
        regEntry === undefined ||
        regEntry.kind !== "local-native" ||
        regEntry.endedAt !== undefined ||
        regEntry.jobState === "done" ||
        regEntry.tmuxSession !== binding.sessionId ||
        (regEntry.ownerHostSocketPath !== undefined &&
          regEntry.ownerHostSocketPath.length > 0 &&
          regEntry.ownerHostSocketPath !== binding.socketPath &&
          !registryRowFromAnotherBoot(regEntry))
      ) {
        const cardText = `${label}: lien natif non vérifié ou révoqué (${childId})`;
        this.#emit({ type: "card", kind: "absent", sessionId: childId, text: cardText });
        this.#showCard([cardText], this.#t("station.card.dismiss"));
        void this.#refresher.maybeRefresh(true);
        return;
      }
    }

    // Fresh live host revalidation: require unique owner + exact host & incarnation.
    const owner = await this.#resolveOwner(binding.sessionId, true);
    if (this.#ended) return;
    if (owner.state !== "found") {
      const reason =
        owner.state === "ambiguous-owner"
          ? "identité ambiguë sur plusieurs hôtes"
          : owner.state === "unknown"
            ? PROVENANCE_INDETERMINATE_LABEL
            : "session absente";
      const cardText = `${label}: ${reason}`;
      this.#emit({
        type: "card",
        kind: owner.state === "ambiguous-owner" ? "ambiguous-owner" : "absent",
        sessionId: childId,
        text: cardText,
      });
      this.#showCard([cardText], this.#t("station.card.dismiss"));
      void this.#refresher.maybeRefresh(true);
      return;
    }

    const incarnationValid =
      owner.session.status === "running" &&
      owner.socketPath === binding.socketPath &&
      owner.session.generation === binding.generation &&
      owner.session.incarnation === binding.incarnation &&
      (binding.pid === undefined ||
        owner.session.pid <= 0 ||
        owner.session.pid === binding.pid);
    if (!incarnationValid) {
      const cardText = `${label}: hôte ou incarnation modifié depuis le rendu`;
      this.#emit({ type: "card", kind: "ended", sessionId: childId, text: cardText });
      this.#showCard([cardText], this.#t("station.card.dismiss"));
      void this.#refresher.maybeRefresh(true);
      return;
    }

    // Preserve F9 MCP attestation requirement at click time as well.
    if (child.origin === "mcp:h2a_run") {
      const attestations = readMcpAttestationsFromStore(h2aRoot);
      if (!attestations.known) {
        const cardText = `${label}: ${PROVENANCE_INDETERMINATE_LABEL} (attestation MCP illisible)`;
        this.#emit({ type: "card", kind: "unknown-view", sessionId: childId, text: cardText });
        this.#showCard([cardText], this.#t("station.card.dismiss"));
        return;
      }
      const matching = attestations.values.filter(
        (a) => a.workerTmuxSession === binding.sessionId,
      );
      const validAttestation =
        matching.length === 1 &&
        owner.session.pid > 0 &&
        matching[0]!.workerPid === owner.session.pid;
      if (!validAttestation) {
        const cardText = `${label}: attestation MCP absente ou expirée`;
        this.#emit({ type: "card", kind: "unknown-view", sessionId: childId, text: cardText });
        this.#showCard([cardText], this.#t("station.card.dismiss"));
        void this.#refresher.maybeRefresh(true);
        return;
      }
    }

    if (this.#activationVersion === version) this.#requestActivation(binding.sessionId, false);
  }

  /**
   * Open a single pinned session clicked by the owner in lazy consultation
   * mode — and ONLY that session. Attaches directly when already live;
   * waits for `initialRefresh` and probes `#resolveOwner` plus all external
   * active-writer sources before queuing any relaunch, and displays externally
   * active sessions as "active ailleurs" without launching a second writer.
   */
  #activatePinnedSession(
    tab: string,
    convId: string,
    label: string,
    hintSessionId?: string,
    explicitGroupKey?: string,
  ): void {
    const ws = this.#rawSnapshot?.workspaces.find((w) =>
      explicitGroupKey !== undefined
        ? workspaceKeyOf(w) === explicitGroupKey
        : w.title === tab,
    );
    const groupKey = ws ? workspaceKeyOf(ws) : (explicitGroupKey ?? `title:${tab}`);
    const pin = ws?.pinned?.find((p) => p.convId === convId);
    const liveSessionId = pin?.sessionId ?? hintSessionId;
    if (liveSessionId !== undefined) {
      this.#requestActivation(liveSessionId, false);
      return;
    }
    const key = `pinned:${convId}`;
    if (
      this.#pinnedActivationInFlight.has(convId) ||
      this.#relaunchInFlight === key ||
      this.#relaunchQueue.some((queued) => queued.key === key)
    ) {
      return;
    }
    const version = ++this.#activationVersion;
    this.#pinnedActivationInFlight.add(convId);
    const epoch = this.#beginActivation();
    void this.#activatePinnedSessionAsync(tab, convId, label, groupKey, version).finally(() => {
      this.#pinnedActivationInFlight.delete(convId);
      this.#settleActivation(epoch);
    });
  }

  async #activatePinnedSessionAsync(
    tab: string,
    convId: string,
    label: string,
    groupKey: string,
    version: number,
  ): Promise<void> {
    if (this.#ended) return;

    if (!this.#initialRefreshDone && this.#initialRefreshPromise !== undefined) {
      const endSub = this.#subscribeEnd();
      try {
        await Promise.race([
          this.#initialRefreshPromise.then(() => undefined, () => undefined),
          endSub.promise,
        ]);
      } finally {
        endSub.unsubscribe();
      }
      if (this.#ended) return;
    }

    if (this.#activationVersion !== version) return;
    const readCurrentPin = () =>
      this.#rawSnapshot?.workspaces
        .find((w) => workspaceKeyOf(w) === groupKey || w.title === tab)
        ?.pinned?.find((p) => p.convId === convId);

    let pin = readCurrentPin();
    if (pin?.sessionId !== undefined) {
      this.#requestActivation(pin.sessionId, false);
      return;
    }

    // ARCH.md §1 L3.1: neither restore nor a click relaunches a conversation
    // stopped by the owner (even in P0), until a named human Resume succeeds.
    if (pin?.stoppedByOwner === true || pin?.reason === "stopped-by-owner") {
      const outcomeNote = pin.stopOutcome === "effect.unknown" ? " (effet inconnu)" : "";
      const cardText = `${label} : arrêt manuel${outcomeNote} — reprendre via h2a resume ${label} --attach`;
      this.#emit({ type: "card", kind: "ended", sessionId: convId, text: cardText });
      this.#showCard([cardText], this.#t("station.card.dismiss"));
      return;
    }

    const probe = await this.#probeActiveWriterForConvId(convId, pin?.relaunch?.name);
    if (this.#ended || this.#activationVersion !== version) return;

    if (probe.kind === "native") {
      this.#requestActivation(probe.sessionId, false);
      return;
    }

    if (probe.kind === "external") {
      this.#externalActivePinned.set(convId, {
        writer: probe.writer,
        seq: ++this.#snapshotSeq,
      });
      this.#redecorate();
      const cardText = `${label}: active ailleurs (${probe.writer.detail})`;
      this.#emit({ type: "card", kind: "controlled-elsewhere", sessionId: convId, text: cardText });
      if (probe.writer.source === "unknown") {
        this.#showCard([cardText], this.#t("station.card.dismiss"));
        return;
      }
      const registry = loadRegistry(this.#options.panel?.snapshotOptions?.registryPath);
      const entries = registry.state === "ok" ? registry.entries.filter((entry) => entry.convId === convId) : [];
      const entry = entries[0];
      const target = entry && entries.every((candidate) => candidate.cwd === entry.cwd && candidate.tool === entry.tool)
        ? { tool: entry.tool, cwd: entry.cwd, conversationId: convId } : undefined;
      this.#showTranscript(`pinned:${convId}`, target);
      return;
    }

    pin = readCurrentPin();
    if (pin?.sessionId !== undefined) {
      this.#requestActivation(pin.sessionId, false);
      return;
    }
    if (pin?.stoppedByOwner === true || pin?.reason === "stopped-by-owner") {
      const outcomeNote = pin.stopOutcome === "effect.unknown" ? " (effet inconnu)" : "";
      const cardText = `${label} : arrêt manuel${outcomeNote} — reprendre via h2a resume ${label} --attach`;
      this.#emit({ type: "card", kind: "ended", sessionId: convId, text: cardText });
      this.#showCard([cardText], this.#t("station.card.dismiss"));
      return;
    }
    const pinStopSlug = safePinnedRunSlug(label);
    const pinStopManagedName =
      pin?.relaunch?.name ?? localSessionName(slugify(pinStopSlug));
    const stopGate = this.#checkOwnerStopUnderLockIfLive({
      convId,
      id: pinStopSlug,
      managedName: pinStopManagedName,
    });
    if (!stopGate.ok) {
      const outcomeNote = stopGate.detail !== undefined
        ? ` (${stopGate.detail === "effect.unknown" ? "effet inconnu" : stopGate.detail})` : "";
      const cardText =
        stopGate.code === "stopped-by-owner"
          ? `${label} : arrêt manuel${outcomeNote} — reprendre via h2a resume ${label} --attach`
          : `${label}: registre indisponible${outcomeNote}`;
      this.#emit({ type: "card", kind: "ended", sessionId: convId, text: cardText });
      this.#showCard([cardText], this.#t("station.card.dismiss"));
      return;
    }
    if (pin?.relaunch === undefined && pin?.activeElsewhere !== undefined) {
      await this.#refresher.maybeRefresh(true)?.catch(() => {});
      if (this.#ended) return;
      pin = readCurrentPin();
      if (pin?.sessionId !== undefined) {
        this.#requestActivation(pin.sessionId, false);
        return;
      }
      if (pin?.activeElsewhere !== undefined) {
        const cardText = `${label}: active ailleurs (${pin.activeElsewhere.detail})`;
        this.#emit({ type: "card", kind: "controlled-elsewhere", sessionId: convId, text: cardText });
        this.#showCard([cardText], this.#t("station.card.dismiss"));
        return;
      }
    }

    const relaunch = pin?.cached === true ? undefined : pin?.relaunch;
    if (relaunch === undefined) {
      this.#showCard(
        [`${label}: ${pin?.reason ?? "unresolved-conversation"} (${convId})`],
        this.#t("station.card.dismiss"),
      );
      return;
    }

    const env: Record<string, string> = {};
    for (const entry of relaunch.env) {
      const at = entry.indexOf("=");
      if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
    }
    const key = `pinned:${convId}`;
    const hasPendingAhead =
      this.#relaunchInFlight !== undefined || this.#relaunchQueue.length > 0;
    const enqueued = this.#enqueueRelaunch(
      {
        key,
        args: [...relaunch.args],
        cwd: relaunch.cwd,
        env,
        groupKey,
        workspaceTitle: tab,
        ...(relaunch.name !== undefined ? { pendingName: relaunch.name } : {}),
        beforeRun: async () => {
          const lockedStop = this.#checkOwnerStopUnderLockIfLive({
            convId,
            id: pinStopSlug,
            managedName: relaunch.name ?? pinStopManagedName,
          });
          if (!lockedStop.ok) {
            return { ok: false, code: lockedStop.code };
          }
          if (!hasPendingAhead) return { ok: true };
          const recheck = await this.#probeActiveWriterForConvId(convId, relaunch.name);
          if (recheck.kind === "native") {
            this.#requestActivation(recheck.sessionId, false);
            return { ok: false, code: "active-elsewhere" };
          }
          if (recheck.kind === "external") {
            this.#externalActivePinned.set(convId, {
              writer: recheck.writer,
              seq: ++this.#snapshotSeq,
            });
            this.#redecorate();
            const cardText = `${label}: active ailleurs (${recheck.writer.detail})`;
            this.#emit({
              type: "card",
              kind: "controlled-elsewhere",
              sessionId: convId,
              text: cardText,
            });
            this.#showCard([cardText], this.#t("station.card.dismiss"));
            return { ok: false, code: "active-elsewhere" };
          }
          return { ok: true };
        },
      },
      true,
    );
    if (enqueued && relaunch.name !== undefined) {
      this.#pendingDisplay.push({ name: relaunch.name, onlyIfIdle: false });
    }
  }

  /** S2: read a restorable row from the current snapshot, by key. */
  #readRelaunchRow(key: string): RightPanelRestorableRow | undefined {
    return this.#rawSnapshot?.workspaces
      .flatMap((workspace) => workspace.restorable ?? [])
      .find((candidate) => candidate.key === key);
  }

  /** S2 D2 from a restorable row: confirmed relaunch of the dead session. */
  #relaunchFromRow(key: string): void {
    const row = this.#readRelaunchRow(key);
    // A line without tokens, cached, or stopped-by-owner offers nothing: zero calls.
    if (!row?.relaunch || row.cached === true || row.reason === "stopped-by-owner") return;
    this.#humanActivatedLine = true;
    this.#showCard(
      [this.#t("station.confirm.relaunch", { session: row.label })],
      this.#t("station.confirm.prompt"),
      () => {
        if (this.#uncertainSince !== undefined) {
          // An uncertain port issue is outstanding (r4 §5): re-read the
          // effect first, then decide on the fresh snapshot — never repeat
          // on a row the new snapshot withdrew.
          void (async () => {
            await this.#refresher.maybeRefresh(true)?.catch(() => {});
            const fresh = this.#readRelaunchRow(key);
            this.#uncertainSince = undefined;
            if (!fresh?.relaunch || fresh.cached === true || fresh.reason === "stopped-by-owner") {
              return;
            }
            this.#enqueueRowRelaunch(fresh);
          })();
          return;
        }
        this.#enqueueRowRelaunch(row);
      },
    );
  }

  /** S2: confirmed D2 effect shared by the row gesture and the end card. */
  #enqueueRowRelaunch(row: RightPanelRestorableRow): void {
    const relaunch = row.relaunch;
    if (!relaunch || row.cached === true || row.reason === "stopped-by-owner") return;
    const env: Record<string, string> = {};
    for (const pin of relaunch.env) {
      const at = pin.indexOf("=");
      if (at > 0) env[pin.slice(0, at)] = pin.slice(at + 1);
    }
    const convId = extractResumedConvIdFromArgv(relaunch.args);
    const enqueued = this.#enqueueRelaunch(
      {
        key: row.key,
        args: [...relaunch.args],
        cwd: relaunch.cwd,
        env,
        restorableKey: row.key,
        ...(relaunch.name !== undefined ? { pendingName: relaunch.name } : {}),
        beforeRun: async () => {
          const lockedStop = this.#checkOwnerStopUnderLockIfLive({
            ...(convId !== undefined ? { convId } : {}),
            ...(relaunch.name !== undefined ? { managedName: relaunch.name } : {}),
          });
          if (!lockedStop.ok) {
            return { ok: false, code: lockedStop.code };
          }
          if (convId === undefined) return { ok: true };
          const check = await this.#probeActiveWriterForConvId(convId, relaunch.name);
          if (check.kind === "native") {
            this.#requestActivation(check.sessionId, false);
            return { ok: false, code: "active-elsewhere" };
          }
          if (check.kind === "external") {
            const cardText = `${row.label}: active ailleurs (${check.writer.detail})`;
            this.#emit({
              type: "card",
              kind: "controlled-elsewhere",
              sessionId: convId,
              text: cardText,
            });
            this.#showCard([cardText], this.#t("station.card.dismiss"));
            return { ok: false, code: "active-elsewhere" };
          }
          return { ok: true };
        },
      },
      true,
    );
    if (enqueued && relaunch.name !== undefined) {
      this.#pendingDisplay.push({ name: relaunch.name, onlyIfIdle: false });
    }
  }

  async #releaseGuard(sessionId: string): Promise<void> {
    const guard = this.#guards.get(sessionId);
    if (!guard) return;
    const link = this.#links.get(guard.socketPath);
    try {
      await link?.client.releaseController(guard.lease);
    } catch (error) {
      if (!isHostAnswer(error)) this.#dropLink(guard.socketPath);
    }
    this.#dropGuard(sessionId, "released");
    this.#emit({ type: "gesture", gesture: "guard-release", sessionId, outcome: "released" });
    void this.#refresher.maybeRefresh(true);
    this.#redecorate();
  }

  async #keepGuard(sessionId: string): Promise<void> {
    let outcome = "kept";
    try {
      const owner = await this.#resolveOwner(sessionId);
      if (owner.state !== "found") throw new Error(owner.state);
      const link = await this.#link(owner.socketPath);
      if (link.brokerProtected) throw new Error("refused-no-capability");
      // A guard lease is never written to nor resized, and never taken by force.
      const lease = await link.client.acquireController(sessionId, this.#controllerId, "human", {
        pid: this.#pid,
        tty: this.#tty,
      });
      this.#setGuard(sessionId, lease, link.socketPath);
      this.#persist(
        withCompatGuard(this.#state, sessionId, {
          generation: lease.generation,
          incarnation: lease.incarnation,
        }),
      );
      this.#emit({ type: "guard", action: "kept", sessionId });
    } catch (error) {
      outcome = error instanceof Error ? singleLine(error.message) : "refused";
      this.#showCard([`${this.#sessionLabel(sessionId)}: ${outcome}`], this.#t("station.card.dismiss"));
    }
    this.#emit({ type: "gesture", gesture: "guard-keep", sessionId, outcome });
    void this.#refresher.maybeRefresh(true);
    this.#redecorate();
  }

  /** `set-manual-pin`: the host is the authority; the value shown is read back. */
  async #setManualPin(sessionId: string, manualPin: boolean): Promise<void> {
    let outcome = "acknowledged";
    try {
      const owner = await this.#resolveOwner(sessionId);
      if (owner.state !== "found") throw new Error(owner.state);
      const link = await this.#link(owner.socketPath);
      if (!link.brokerProtected || typeof link.client.setManualPin !== "function") {
        throw new Error("refused-no-capability");
      }
      await link.client.setManualPin({
        sessionId,
        incarnation: owner.session.incarnation,
        manualPin,
      });
    } catch (error) {
      outcome = error instanceof Error ? singleLine(error.message) : "refused";
      this.#showCard([`${this.#sessionLabel(sessionId)}: ${outcome}`], this.#t("station.card.dismiss"));
    }
    this.#emit({
      type: "gesture",
      gesture: manualPin ? "pin-set" : "pin-remove",
      sessionId,
      outcome,
    });
    // Whatever the gesture returned, the line shows the value read from the host.
    await this.#refresher.maybeRefresh(true);
    this.#redecorate();
  }

  // --- draft recovery view ----------------------------------------------------

  #draftLabels(): DraftRecoveryLabels {
    const same = <T extends string>(values: readonly T[]): Record<T, string> =>
      Object.fromEntries(values.map((value) => [value, value])) as unknown as Record<T, string>;
    return {
      title: this.#t("station.row.draftKept"),
      // Outcome codes are machine values: never localised.
      submission: same(["pending", "submitted", "uncertain", "refused"] as const),
      draft: same(["untouched", "restoring-on-ready", "restored", "saved-for-recovery"] as const),
      message: this.#t("station.draft.message"),
      draftWord: this.#t("station.draft.draftWord"),
      bytes: this.#t("station.draft.bytes"),
      purged: this.#t("station.draft.purged"),
      retainedKeystrokes: this.#t("station.draft.retainedKeystrokes"),
      actions: {
        export: this.#t("station.draft.action.export"),
        replace: this.#t("station.draft.action.replace"),
        delete: this.#t("station.draft.action.delete"),
      },
      confirm: this.#t("station.confirm.prompt"),
      hint: this.#t("station.draft.hint"),
    };
  }

  #draftRecord(ref: StationDraftRef): DraftRecoveryRecord | undefined {
    return this.#draftStatus
      .get(ref.sessionId)
      ?.drafts?.find(
        (draft) =>
          draft.applicationIncarnation === ref.applicationIncarnation &&
          draft.requestId === ref.requestId,
      );
  }

  async #draftLink(sessionId: string): Promise<HostLink | undefined> {
    const owner = this.#inventory?.sessions.find((session) => session.id === sessionId);
    if (!owner) return undefined;
    try {
      return await this.#link(owner.socketPath);
    } catch {
      return undefined;
    }
  }

  async #openRecoveryView(sessionId: string, rowId: string): Promise<void> {
    const [, applicationIncarnation, requestId] = rowId.split(":");
    if (applicationIncarnation === undefined || requestId === undefined) return;
    const ref: StationDraftRef = { sessionId, applicationIncarnation, requestId };
    const summary = this.#draftRecord(ref);
    if (!summary) return;
    const link = await this.#draftLink(sessionId);
    let content: Uint8Array | undefined;
    try {
      content = await link?.client.readDraft?.(ref);
    } catch {
      content = undefined;
    }
    const view = new DraftRecoveryView({ ...summary, content }, this.#draftLabels(), {
      onAction: (action) => {
        void this.#runDraftAction(ref, action).catch(() => {});
      },
      onClose: () => {
        this.#recoveryView = undefined;
        this.#panel.setOverlay(undefined);
      },
    });
    this.#recoveryView = { view, ref };
    this.#panel.setOverlay(view);
  }

  /** The view follows the host: a proven restitution purges what it shows. */
  #refreshRecoveryView(): void {
    const open = this.#recoveryView;
    if (!open) return;
    const summary = this.#draftRecord(open.ref);
    if (!summary) return;
    const keepContent = summary.draft !== "restored" ? open.view.record.content : undefined;
    open.view.update({ ...summary, content: keepContent });
    if (this.#panel.overlay() === open.view) this.#panel.paint();
  }

  async #runDraftAction(ref: StationDraftRef, action: DraftRecoveryAction): Promise<void> {
    const open = this.#recoveryView;
    if (!open || open.ref !== ref) return;
    const label = this.#draftLabels().actions[action];
    let status: string;
    if (action === "export") {
      status = this.#exportDraft(open.view.record);
    } else {
      const link = await this.#draftLink(ref.sessionId);
      const operation = action === "replace" ? link?.client.replaceDraft : link?.client.deleteDraft;
      let outcome: StationDraftOutcome;
      try {
        outcome =
          link && typeof operation === "function"
            ? await operation.call(link.client, ref)
            : { ok: false, reason: "refused-no-capability" };
      } catch (error) {
        outcome = { ok: false, reason: error instanceof Error ? singleLine(error.message) : "refused" };
      }
      status = outcome.ok ? this.#t("station.draft.done", { action: label }) : outcome.reason;
      this.#emit({
        type: "gesture",
        gesture: `draft-${action}`,
        sessionId: ref.sessionId,
        outcome: outcome.ok ? "done" : outcome.reason,
      });
      await this.#refresher.maybeRefresh(true);
      if (outcome.ok && action === "delete") {
        this.#recoveryView = undefined;
        this.#panel.setOverlay(undefined);
        this.#redecorate();
        return;
      }
    }
    if (this.#recoveryView?.ref === ref) {
      this.#recoveryView.view.setStatus(status);
      this.#panel.paint();
    }
    this.#redecorate();
  }

  /** Raw export: the exact saved bytes, in an owner-only file. */
  #exportDraft(record: DraftRecoveryRecord): string {
    const bytes = draftExportBytes(record);
    const directory =
      this.#options.exportDir ??
      (this.#options.statePath !== undefined
        ? join(dirname(this.#options.statePath), "draft-exports")
        : undefined);
    let outcome: string;
    let status: string;
    if (bytes === undefined || directory === undefined) {
      outcome = "unavailable";
      status = this.#t("station.draft.exportFailed", { reason: "unavailable" });
    } else {
      const safe = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
      const path = join(
        directory,
        `${safe(record.sessionId)}-${safe(record.requestId)}-${this.#runtime.now()}.bin`,
      );
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        // `wx`: never overwrite, never follow a planted symlink.
        writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
        outcome = path;
        status = this.#t("station.draft.exported", { path });
      } catch (error) {
        outcome = "failed";
        status = this.#t("station.draft.exportFailed", {
          reason: (error as NodeJS.ErrnoException | undefined)?.code ?? "error",
        });
      }
    }
    this.#emit({ type: "gesture", gesture: "draft-export", sessionId: record.sessionId, outcome });
    return status;
  }

  // --- switch -----------------------------------------------------------------

  /** t0, synchronously with the gesture that asks for the switch. */
  #requestActivation(sessionId: string, takeover: boolean): void {
    this.#activationVersion += 1;
    // S2: a human gesture activated a line: no initial auto-display afterwards.
    this.#humanActivatedLine = true;
    const row = this.#rawSnapshot?.workspaces.flatMap((workspace) => workspace.sessions)
      .find((candidate) => candidate.id === sessionId);
    if (row?.stoppedByOwner === true) {
      const label = row.label || row.id;
      const note = row.stopOutcome === "effect.unknown" ? " (effet inconnu)" : "";
      const text = `${label} : arrêt manuel${note} — reprendre via h2a resume ${label}`;
      this.#emit({ type: "card", kind: "ended", sessionId: row.convId ?? row.id, text });
      this.#showCard([text], this.#t("station.card.dismiss"));
      return;
    }
    if (row?.unmanaged || isUnmanagedSessionId(sessionId) || row?.readOnlyConversation !== undefined) {
      const target = row?.unmanagedProcess ? { process: row.unmanagedProcess } : row?.readOnlyConversation ?? undefined;
      this.#showTranscript(sessionId, target);
      return;
    }
    this.#closeTranscript();
    const view = this.#liveView();
    if (
      view !== undefined &&
      view.sessionId === sessionId &&
      view.active !== undefined &&
      view.transportFailure === undefined
    ) {
      // A→A under a valid lease: no request, no reset, no card.
      this.#panel.focusCli();
      this.#emit({ type: "same-session", sessionId });
      return;
    }
    const epoch = this.#beginActivation();
    this.#request = { type: "activate", sessionId, takeover, epoch };
    this.#wakeLoop();
  }

  /** Freeze the input and drop what was still queued for the session shown. */
  #freeze(): void {
    this.#gate = "frozen";
    const dropped = this.#view?.purgePendingInput() ?? 0;
    if (dropped > 0) this.#emit({ type: "input-purged", bytes: dropped, reason: "transition" });
  }

  /** #793: close the gate before publishing; only this epoch may reopen it. */
  #beginActivation(): number {
    const epoch = ++this.#activationEpoch;
    this.#activationInFlight = true;
    this.#activationDropped = false;
    this.#freeze();
    this.#showActivationStatus("station.notice.switchingInputPaused");
    return epoch;
  }

  /** Settlement of `epoch`: open the gate, then signal readiness and retention. */
  #settleActivation(epoch: number): void {
    if (epoch !== this.#activationEpoch) return;
    this.#activationInFlight = false;
    if (this.#ended) return;
    this.#gate = "open";
    this.#emit({ type: "input-ready", epoch, sessionId: this.#displayed?.id });
    if (this.#activationDropped) {
      this.#activationDropped = false;
      this.#showActivationStatus("station.notice.inputDiscarded");
      this.#discardedStatusText = this.#statusText;
    } else {
      this.#clearActivationStatus();
    }
  }

  /** Drop user bytes received while the gate is closed; never buffered, never dispatched. */
  #dropDuringActivation(bytes: number): void {
    if (bytes <= 0) return;
    this.#emit({ type: "input-dropped", bytes, reason: "transition" });
    if (this.#activationInFlight) this.#activationDropped = true;
  }

  #showActivationStatus(key: string): void {
    const text = this.#t(key);
    this.#emit({ type: "notice", key });
    this.#statusText = text;
    this.#panel.setPortfolioWriteError(text);
    this.#panel.paint();
  }

  #clearActivationStatus(): void {
    if (this.#statusText === undefined) return;
    this.#statusText = undefined;
    this.#discardedStatusText = undefined;
    this.#panel.setPortfolioWriteError(undefined);
    this.#panel.paint();
  }

  /** Startup opens the gate only when no activation is pending or in flight. */
  #openGateAtStartup(): void {
    if (this.#ended || this.#activationInFlight || this.#request !== undefined) return;
    this.#gate = "open";
    this.#clearActivationStatus();
  }

  /** t2 — hold B before leaving A. */
  async #hold(
    link: HostLink,
    state: NativeTerminalSessionState,
    takeover: boolean,
  ): Promise<HoldResult> {
    const sessionId = state.id;
    const guard = this.#guards.get(sessionId);
    if (guard) {
      // A guard is promoted only after a fresh comparison of
      // generation/incarnation/controllerEpoch.
      if (guard.socketPath === link.socketPath && this.#guardIsCurrent(guard, state)) {
        this.#guards.delete(sessionId);
        // The lease is the active one now: it is no longer a persisted guard.
        this.#persist(withoutCompatGuard(this.#state, sessionId));
        this.#emit({ type: "guard", action: "promoted", sessionId });
        return { ok: true, lease: guard.lease, wasGuard: true };
      }
      // That lease alone is retired; the shared client stays open.
      this.#dropGuard(sessionId, "stale");
    }
    const acquire = (): Promise<NativeTerminalControllerLease> =>
      link.client.acquireController(sessionId, this.#controllerId, "human", {
        takeover,
        pid: this.#pid,
        tty: this.#tty,
      });
    try {
      return { ok: true, lease: await acquire(), wasGuard: false };
    } catch (error) {
      if (isAlreadyControlled(error)) {
        const holder = state.controller;
        if (holder === undefined || holder === null || holder.tty === "unknown") {
          // A lease without terminal identity is short-lived: one retry.
          await this.#runtime.delay(STATION_UNKNOWN_TTY_RETRY_MS);
          try {
            return { ok: true, lease: await acquire(), wasGuard: false };
          } catch (retryError) {
            if (!isAlreadyControlled(retryError)) return this.#holdFailure(link, retryError);
          }
        }
        let fresh = state;
        try {
          fresh = await link.client.state(sessionId);
        } catch {
          /* keep the state read at t1 for the card */
        }
        return { ok: false, reason: "controlled-elsewhere", state: fresh };
      }
      return this.#holdFailure(link, error);
    }
  }

  #holdFailure(link: HostLink, error: unknown): HoldResult {
    if (isDefinitiveNativeTerminalAbsence(error)) return { ok: false, reason: "absent" };
    if (isHostAnswer(error)) return { ok: false, reason: "ended" };
    this.#dropLink(link.socketPath);
    return { ok: false, reason: "host-silent" };
  }

  /** Undo the hold of a switch that is abandoned before A was left. */
  async #giveBack(link: HostLink, held: Extract<HoldResult, { ok: true }>): Promise<void> {
    if (held.wasGuard) {
      this.#setGuard(held.lease.id, held.lease, link.socketPath);
      this.#persist(
        withCompatGuard(this.#state, held.lease.id, {
          generation: held.lease.generation,
          incarnation: held.lease.incarnation,
        }),
      );
      return;
    }
    try {
      await link.client.releaseController(held.lease);
    } catch (error) {
      if (!isHostAnswer(error)) this.#dropLink(link.socketPath);
    }
  }

  /** t3 — bounded wait for the human write still in flight to A. */
  async #inFlightSettled(view: NativeSessionView): Promise<boolean> {
    if (!view.hasInFlightInput()) return true;
    let settled = false;
    await Promise.race([
      view.drainInputPump().then(() => {
        settled = true;
      }),
      this.#runtime.delay(STATION_SWITCH_INPUT_WAIT_MS),
    ]);
    return settled || !view.hasInFlightInput();
  }

  /** t3 — leave A: synthetic release and focus-out, modes undone, guard or release. */
  async #leave(view: NativeSessionView): Promise<void> {
    const current = view.active;
    const displayed = this.#displayed;
    if (this.#launch?.view === view) this.#launch = undefined;
    if (this.#history?.view === view) this.#discardHistory(this.#history);
    // The screen left behind is the provisional image of the next return.
    if (displayed !== undefined) this.#refreshFrameOnLeave(view.sessionId, this.#links.get(displayed.socketPath));
    if (current !== undefined && view.transportFailure === undefined) {
      const press = this.#heldPress;
      const synthetic =
        (press ? syntheticMouseRelease(press) : "") +
        (view.modes.isFocusReportingEnabled() ? FOCUS_OUT : "");
      if (synthetic.length > 0) {
        try {
          await current.client.write(current.lease, synthetic);
        } catch {
          /* the session is being left: a lost synthetic event changes nothing */
        }
      }
    }
    this.#heldPress = undefined;
    this.#selection = undefined;
    view.detached = true;
    view.leaveForSwitch();
    this.#stdout.write(STATION_MOTION_OFF);
    view.active = undefined;
    if (current !== undefined && displayed !== undefined) {
      const link = this.#links.get(displayed.socketPath);
      if (link === undefined || view.transportFailure !== undefined) {
        /* the connection is gone and its leases with it */
      } else if (link.brokerProtected) {
        // The host protects the composer: A is released, adapter or not.
        try {
          await link.client.releaseController(current.lease);
        } catch (error) {
          if (!isHostAnswer(error)) this.#dropLink(link.socketPath);
        }
        this.#emit({ type: "lease-released", sessionId: view.sessionId });
      } else {
        // Compatibility guard: the lease is kept, never written to nor resized.
        // Demote its terminal responder so host resumes handling ESC[6n] safely.
        if (this.#isTtyResponder()) {
          await link.client.setControllerResponder?.(current.lease, false).catch(() => {});
        }
        this.#setGuard(view.sessionId, current.lease, link.socketPath);
        this.#persist(
          withCompatGuard(this.#state, view.sessionId, {
            generation: current.lease.generation,
            incarnation: current.lease.incarnation,
          }),
        );
        this.#emit({ type: "guard", action: "kept", sessionId: view.sessionId });
      }
    }
    view.dispose();
    this.#view = undefined;
    this.#bar = undefined;
  }

  #sizeKey(state: Pick<NativeTerminalSessionState, "id" | "generation" | "incarnation">): string {
    return `${state.id}\u0000${state.generation}\u0000${state.incarnation}`;
  }

  #setTitle(): void {
    const displayed = this.#displayed;
    if (!displayed || !this.#titlePushed) return;
    const title = singleLine(
      this.#t("station.title", { group: displayed.tab ?? "other", session: displayed.label }),
      120,
    ).replace(/[\x07\x1b]/g, "");
    this.#stdout.write(`${ESC}]2;${title}\x07`);
  }

  /** t5 — paint B: its own bar, its lease, then the filtered replay. */
  async #paint(
    link: HostLink,
    lease: NativeTerminalControllerLease,
    state: NativeTerminalSessionState,
  ): Promise<void> {
    const sessionId = state.id;
    const bar = this.#options.createStatusBar(sessionId);
    bar.setRightPanel(this.#panel);
    bar.setRightPanelMarkerProvider(() => this.#panel.statusBarMarker());
    bar.setSelectedDelegatedNamesProvider(() => this.#panel.selectedDelegatedNamesForBar());
    const sizeKey = this.#sizeKey(state);
    const view = createSessionView({
      sessionId,
      stdout: this.#stdout,
      now: () => this.#runtime.now(),
      tty: this.#tty,
      statusBar: bar,
      ownOuterMouse: true,
      saveTerminalReset: this.#runtime.saveTerminalReset,
      getChildCols: () => this.#panel.childCols(this.#stdout.columns ?? 0),
      onCrashLog: this.#logCrash,
      controllerId: this.#controllerId,
      onControllerLost: (loss) => {
        this.#pendingLoss = loss;
      },
      // S1.6: a session is resized only when its geometry really differs.
      resizeGate: (cols, rows) => {
        const last = this.#sizes.get(sizeKey);
        if (last !== undefined && last.cols === cols && last.rows === rows) return false;
        this.#sizes.set(sizeKey, { cols, rows });
        return true;
      },
    });
    bar.setOnBeforeActivate(() => view.saveReset());
    if (this.#titlePushed) view.undoRegistry.set("h2a-title", STATION_TITLE_POP);
    this.#view = view;
    this.#bar = bar;
    this.#inputClosedUntilReconnect = false;
    // Wrapped plain URLs are linked only while this live session is shown
    // undisturbed (pane link fix).
    bar.setLinkifyGate?.(
      () =>
        this.#bar === bar &&
        this.#view === view &&
        view.active !== undefined &&
        !view.detached &&
        this.#history === undefined &&
        this.#transcript === undefined &&
        this.#launch === undefined &&
        this.#selection === undefined &&
        this.#ended === undefined,
    );
    this.#pendingLoss = undefined;
    this.#displayed = {
      id: sessionId,
      socketPath: link.socketPath,
      label: this.#sessionLabel(sessionId),
      tab: this.#tabOf(sessionId),
      tabKey: this.#tabKeyOf(sessionId),
      generation: state.generation,
      incarnation: state.incarnation,
    };
    // Publish-then-enable: the receipt knows the mouse before it is on again.
    view.enableOuterMouse();
    if (this.#isTtyResponder()) {
      try {
        const promoted = await link.client.setControllerResponder?.(lease, true);
        if (typeof promoted?.responderFromSeq === "number") {
          view.setCatchUpUntilSeq(promoted.responderFromSeq);
        } else if (typeof state.latestSeq === "number") {
          view.setCatchUpUntilSeq(state.latestSeq);
        }
      } catch {
        // Older host or mock without set-controller-responder.
      }
    }
    await view.attachLease({ client: this.#viewClient(link), lease }, () => {
      this.#panel.paint();
    });
    this.#setTitle();
    const tabKey = this.#displayed.tabKey ?? this.#displayed.tab;
    if (tabKey !== undefined) this.#persist(withDisplayedSession(this.#state, tabKey, sessionId));
    this.#redecorate();
    this.#catchUpPending = true;
    this.#idlePollMs = IDLE_POLL_MIN_MS;
    this.#statePollMs = STATE_POLL_MS;
    this.#nextStatePollAt = this.#runtime.now() + this.#statePollMs;
    await this.#follow(view);
  }

  /** t6 — bounded station status request; a late reply is swallowed later. */
  async #sentinel(): Promise<void> {
    if (this.#stdin.isTTY !== true || (this.#stdout as { isTTY?: boolean }).isTTY !== true) {
      this.#emit({ type: "sentinel", outcome: "skipped" });
      return;
    }
    this.#sentinelCarry = Buffer.alloc(0);
    let answered = false;
    const reply = new Promise<void>((resolve) => {
      this.#sentinelWaiter = () => {
        answered = true;
        resolve();
      };
    });
    this.#stdout.write(STATION_SENTINEL_QUERY);
    await Promise.race([reply, this.#runtime.delay(this.#sentinelTimeoutMs)]);
    this.#sentinelWaiter = undefined;
    this.#sentinelCarry = Buffer.alloc(0);
    if (answered) {
      this.#emit({ type: "sentinel", outcome: "answered" });
    } else {
      this.#lateSentinels += 1;
      this.#emit({ type: "sentinel", outcome: "timeout" });
    }
  }

  async #switchTo(
    sessionId: string,
    options: { initial?: boolean; takeover?: boolean; epoch?: number } = {},
  ): Promise<"displayed" | "refused" | "same"> {
    const from = this.#view;
    const fromLive = this.#liveView();
    const fromLease = fromLive?.active;
    if (
      fromLive !== undefined &&
      fromLive.sessionId === sessionId &&
      fromLease !== undefined &&
      fromLive.transportFailure === undefined
    ) {
      // A hard relaunch replaces the incarnation under the displayed view:
      // the inventory then carries a newer generation than the held lease,
      // and only a full switch takes the fresh lease (B-9). Otherwise this
      // request is a no-op that keeps the focus on the CLI.
      const known = this.#inventory?.sessions.find((session) => session.id === sessionId);
      if (
        known === undefined ||
        (known.generation === fromLease.lease.generation &&
          known.incarnation === fromLease.lease.incarnation)
      ) {
        this.#panel.focusCli();
        this.#emit({ type: "same-session", sessionId });
        if (options.epoch !== undefined) this.#settleActivation(options.epoch);
        return "same";
      }
    }
    const deferFreeze = options.initial === true && fromLive === undefined;
    if (!deferFreeze) {
      this.#freeze();
    }
    // #793: direct calls begin here; request-driven calls carry their epoch.
    const epoch = options.epoch ?? this.#beginActivation();
    let activationFailed = false;
    try {
      // t1 — read B at its owner.
      const owner = await this.#resolveOwner(sessionId, false, true);
      // The detach byte closes the station even in the middle of a switch.
      if (this.#ended) return "refused";
      if (deferFreeze && (this.#humanActivatedLine || this.#request !== undefined)) {
        return "refused";
      }
      if (owner.state === "absent") return this.#refuse(sessionId, "absent");
      if (owner.state === "ambiguous-owner") return this.#refuse(sessionId, "ambiguous-owner");
      if (owner.state === "unknown") return this.#refuse(sessionId, "unknown-view");
      let link: HostLink;
      let state: NativeTerminalSessionState;
      try {
        link = await this.#link(owner.socketPath);
        state = await link.client.state(sessionId);
      } catch (error) {
        if (isDefinitiveNativeTerminalAbsence(error)) return this.#refuse(sessionId, "absent");
        if (!isHostAnswer(error)) this.#dropLink(owner.socketPath);
        return this.#refuse(sessionId, "host-silent");
      }
      if (this.#ended) return "refused";
      if (deferFreeze && (this.#humanActivatedLine || this.#request !== undefined)) {
        return "refused";
      }
      if (!sameSessionIdentity(owner.session, state)) return this.#refuse(sessionId, "unknown-view");
      if (state.status !== "running") return this.#refuse(sessionId, "ended", state);

      // t2 — hold B before leaving A.
      const held = await this.#hold(link, state, options.takeover === true);
      if (this.#ended || (deferFreeze && (this.#humanActivatedLine || this.#request !== undefined))) {
        if (held.ok) await this.#giveBack(link, held);
        return "refused";
      }
      if (!held.ok) return this.#refuse(sessionId, held.reason, held.state ?? state);
      if (!sameSessionIdentity(state, held.lease)) {
        await this.#giveBack(link, held);
        return this.#refuse(sessionId, "unknown-view");
      }
      let fresh = state;
      try {
        fresh = await link.client.state(sessionId);
      } catch {
        /* the follow loop reports what happens next */
      }
      if (!sameSessionIdentity(fresh, held.lease)) {
        await link.client.releaseController(held.lease).catch(() => {});
        return this.#ended ? "refused" : this.#refuse(sessionId, "unknown-view");
      }
      if (this.#ended || (deferFreeze && (this.#humanActivatedLine || this.#request !== undefined))) {
        await this.#giveBack(link, held);
        return "refused";
      }

      // Freeze only for the brief terminal paint + sentinel when initial acquisition deferred it.
      if (deferFreeze) {
        this.#freeze();
      }

      // t3 — leave A (or discard a view that already ended on a card).
      if (fromLive !== undefined) {
        const settled = await this.#inFlightSettled(fromLive);
        if (this.#ended || !settled) {
          await this.#giveBack(link, held);
          return this.#ended ? "refused" : this.#refuse(sessionId, "input-in-flight");
        }
        await this.#leave(fromLive);
      } else if (from !== undefined) {
        from.dispose();
        this.#view = undefined;
        this.#bar = undefined;
      }

      // t4 — neutral terminal, nothing erased: the last known image of B goes
      // over A at once, its exact screen right after (pane display, subject 2).
      // The very first paint keeps the shell scrollback.
      if (options.initial !== true) {
        this.#stdout.write(STATION_SWITCH_SEQUENCE);
        this.#paintProvisional(state);
      }

      // t5 — paint B.
      await this.#paint(link, held.lease, fresh);

      // t6 — sentinel, focus-in, open the input for B.
      const view = this.#liveView();
      this.#panel.setOverlay(undefined);
      if (view !== undefined && view.active !== undefined) {
        // The cursor of the panel follows the session now displayed and focus
        // returns to the CLI before the sentinel goes out, so all transition
        // painting precedes the query.
        this.#panel.selectSessionById(sessionId);
        this.#panel.focusCli();
        await this.#sentinel();
        if (view.modes.isFocusReportingEnabled() && this.#outerFocus !== "lost") {
          const active = view.active;
          if (active !== undefined) {
            await active.client.write(active.lease, FOCUS_IN).catch(() => {});
          }
        }
        this.#emit({
          type: "displayed",
          sessionId,
          tab: this.#displayed?.tab,
          socketPath: link.socketPath,
          panelOpen: this.#panel.isOpen(),
          initial: options.initial === true,
        });
      }
      return "displayed";
    } catch (error) {
      activationFailed = true; // #793: fail closed, but propagate as before.
      throw error;
    } finally {
      this.#sentinelWaiter = undefined;
      this.#sentinelCarry = Buffer.alloc(0);
      // Refused: the station is back on A, unchanged. Displayed: B is open.
      // Only the current epoch settles; a stale epilogue reopens nothing.
      if (!activationFailed) this.#settleActivation(epoch);
    }
  }

  // --- pane display: current screen first, launch card, history on demand ----

  #displayedLink(): HostLink | undefined {
    const displayed = this.#displayed;
    return displayed ? this.#links.get(displayed.socketPath) : undefined;
  }

  #rememberFrame(key: string, frame: ScreenFrame): void {
    this.#frames.delete(key);
    this.#frames.set(key, frame);
    while (this.#frames.size > PROVISIONAL_FRAMES_MAX) {
      const oldest = this.#frames.keys().next().value;
      if (oldest === undefined) break;
      this.#frames.delete(oldest);
    }
  }

  /**
   * t4 — the last known image of B, painted at once over A (no erase in
   * between). Written at absolute positions of the session area: the bar and
   * the view of B do not exist yet. The exact screen replaces it right after.
   */
  #paintProvisional(state: NativeTerminalSessionState): boolean {
    const frame = this.#frames.get(this.#sizeKey(state));
    if (frame === undefined) return false;
    const geom = this.#panel.geometry(this.#stdout.columns ?? 0, this.#stdout.rows ?? 0);
    if (geom.childCols !== frame.cols || geom.childCols <= 0) return false;
    const start = geom.childStartCol || 1;
    const rows = Math.min(frame.rows, geom.childRows);
    const screen = activeRows(frame);
    let out = "\x1b[?2026h\x1b[0m";
    for (let y = 0; y < rows; y += 1) {
      // Erase the session columns of the row only, then write it: the panel
      // beside it is never touched.
      const row = (screen[y] ?? "").replace(/\x1b\[K$/, "");
      out += `\x1b[${y + 1};${start}H\x1b[${frame.cols}X${row}\x1b[0m`;
    }
    out += "\x1b[?2026l";
    this.#stdout.write(out);
    this.#emit({ type: "frame", sessionId: state.id, kind: "provisional", rows });
    return true;
  }

  /** The exact screen of the displayed session, painted in place (one write). */
  #paintExact(view: NativeSessionView, frame: ScreenFrame): void {
    view.paintFrame(frame);
    const displayed = this.#displayed;
    if (displayed !== undefined && displayed.id === view.sessionId) {
      this.#rememberFrame(this.#sizeKey(displayed), frame);
    }
    this.#emit({ type: "frame", sessionId: view.sessionId, kind: "exact", rows: frame.rows });
  }

  /** The screen of a session left behind, kept for its next provisional image. */
  #refreshFrameOnLeave(sessionId: string, link: HostLink | undefined): void {
    const displayed = this.#displayed;
    if (!link?.screenSnapshot || !link.client.snapshot || displayed === undefined) return;
    const key = this.#sizeKey(displayed);
    void link.client
      .snapshot(sessionId)
      .then((snapshot) => {
        if (snapshot.generation === displayed.generation && snapshot.incarnation === displayed.incarnation) {
          this.#rememberFrame(key, snapshot.frame);
        }
      })
      .catch(() => undefined);
  }

  /**
   * First read of a view (switch, reconnection, viewport closed): the current
   * screen only. A host with `snapshot` gives it in one round trip; an older
   * host gives the retained bytes, rebuilt here into the same frame. Returns
   * false when the raw replay must be relayed instead (no engine).
   */
  async #firstPaint(
    view: NativeSessionView,
    current: { client: NativeTerminalAttachClient; lease: NativeTerminalControllerLease },
  ): Promise<"done" | "raw"> {
    const link = this.#displayedLink();
    if (link?.screenSnapshot && typeof link.client.snapshot === "function") {
      const endSub = this.#subscribeEnd();
      let snapshot: Awaited<ReturnType<NonNullable<StationHostClient["snapshot"]>>> | undefined;
      try {
        snapshot = await Promise.race([
          link.client.snapshot(view.sessionId, NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS),
          endSub.promise.then(() => undefined),
        ]);
      } finally {
        endSub.unsubscribe();
      }
      if (snapshot === undefined || this.#ended || this.#view !== view || this.#transcript) return "done";
      this.#catchUpPending = false;
      if (
        snapshot.ageMs < STATION_LAUNCH_LIVE_AFTER_MS &&
        this.#launch === undefined &&
        snapshot.state?.status !== "exited"
      ) {
        // Subject 3: the CLI is starting. Its boot is not streamed: a card
        // waits for it to settle, its current screen comes at once after.
        const now = this.#runtime.now();
        this.#launch = {
          view,
          startedAt: now - snapshot.ageMs,
          lastSeq: snapshot.frame.seq,
          lastChangeAt: now,
          lastCardAt: 0,
          preview: lastTextLines(activeRows(snapshot.frame), LAUNCH_PREVIEW_LINES),
          forced: false,
        };
        this.#paintLaunchCard(view, this.#launch);
        this.#emit({ type: "launch", sessionId: view.sessionId, phase: "card", elapsedMs: snapshot.ageMs });
        return "done";
      }
      this.#paintExact(view, snapshot.frame);
      this.#flushPanelEscape();
      if (snapshot.state !== undefined) await this.#afterState(view, snapshot.state, current.lease);
      return "done";
    }
    return "raw";
  }

  #paintLaunchCard(view: NativeSessionView, card: LaunchCard): void {
    const rows = view.statusBar.childRows() ?? this.#stdout.rows ?? 24;
    const cols = this.#panel.childCols(this.#stdout.columns ?? 0) || (this.#stdout.columns ?? 80);
    const now = this.#runtime.now();
    card.lastCardAt = now;
    view.paintOverlay(
      launchCardFrame({
        rows,
        cols,
        elapsedMs: Math.max(0, now - card.startedAt),
        preview: card.preview,
        locale: this.#locale,
        labels: {
          title: this.#t("station.launch.title", { session: this.#sessionLabel(view.sessionId) }),
          lastLines: this.#t("station.launch.lastLines"),
          hint: this.#t("station.launch.hint"),
          empty: this.#t("station.launch.empty"),
        },
      }),
    );
  }

  /**
   * Subject 3 — while the card is up: the CLI is settled once it printed
   * nothing for STATION_LAUNCH_SETTLE_MS and its shell no longer holds the
   * terminal; it goes live 5 s after its start at the latest, or at once when
   * the owner asks. Its current screen then comes in one paint.
   */
  async #launchTick(view: NativeSessionView): Promise<void> {
    const card = this.#launch;
    const current = view.active;
    const link = this.#displayedLink();
    if (card === undefined || current === undefined || !link?.client.snapshot) {
      this.#launch = undefined;
      this.#catchUpPending = true;
      return;
    }
    let snapshot: Awaited<ReturnType<NonNullable<StationHostClient["snapshot"]>>>;
    try {
      snapshot = await link.client.snapshot(view.sessionId);
    } catch (error) {
      if (this.#ended || this.#view !== view || this.#transcript) return;
      this.#launch = undefined;
      this.#catchUpPending = true;
      if (isDefinitiveNativeTerminalAbsence(error)) {
        await this.#cardOnDisplayed(
          "disappeared",
          this.#t("station.card.disappeared", { session: this.#sessionLabel(view.sessionId) }),
        );
        return;
      }
      view.markTransportFailure(current, error);
      return;
    }
    if (this.#ended || this.#view !== view || this.#launch !== card) return;
    const now = this.#runtime.now();
    if (snapshot.frame.seq !== card.lastSeq) {
      card.lastSeq = snapshot.frame.seq;
      card.lastChangeAt = now;
    }
    card.preview = lastTextLines(activeRows(snapshot.frame), LAUNCH_PREVIEW_LINES);
    if (snapshot.state !== undefined && snapshot.state.status === "exited") {
      this.#launch = undefined;
      this.#paintExact(view, snapshot.frame);
      await this.#afterState(view, snapshot.state, current.lease);
      return;
    }
    const elapsedMs = Math.max(0, now - card.startedAt);
    const settled =
      card.lastSeq > 0 &&
      now - card.lastChangeAt >= STATION_LAUNCH_SETTLE_MS &&
      snapshot.state?.applicationFacet !== "shell";
    const reason: "forced" | "settled" | "deadline" | undefined = card.forced
      ? "forced"
      : settled
        ? "settled"
        : elapsedMs >= STATION_LAUNCH_LIVE_AFTER_MS
          ? "deadline"
          : undefined;
    if (reason !== undefined) {
      this.#launch = undefined;
      this.#paintExact(view, snapshot.frame);
      this.#emit({ type: "launch", sessionId: view.sessionId, phase: "live", reason, elapsedMs });
      if (snapshot.state !== undefined) await this.#afterState(view, snapshot.state, current.lease);
      return;
    }
    if (now - card.lastCardAt >= LAUNCH_CARD_REPAINT_MS) this.#paintLaunchCard(view, card);
  }

  /** Owner input while the card is up: Enter shows the CLI live at once. */
  #launchInput(chunk: Buffer): boolean {
    const card = this.#launch;
    if (card === undefined || this.#panel.hasPanelFocus()) return false;
    const text = chunk.toString("latin1");
    if (text.startsWith("\x1b[<") || text.startsWith("\x1b[M")) return false;
    card.forced = true;
    this.#wakeLoop();
    // Enter only asks for the live screen; anything else typed goes on to the CLI.
    return text === "\r" || text === "\n";
  }

  // --- history viewport -------------------------------------------------------

  #historyGeometry(view: NativeSessionView): { rows: number; cols: number; viewRows: number } {
    const rows = view.statusBar.childRows() ?? this.#stdout.rows ?? 24;
    const cols = this.#panel.childCols(this.#stdout.columns ?? 0) || (this.#stdout.columns ?? 80);
    return { rows, cols, viewRows: Math.max(1, rows - 1) };
  }

  /** Open the history of the displayed session in the pane (wheel, PgUp). */
  #openHistory(initialLines: number): void {
    const view = this.#liveView();
    if (view === undefined || view.active === undefined || this.#history !== undefined || this.#launch !== undefined) {
      return;
    }
    const displayed = this.#displayed;
    const frame = displayed ? this.#frames.get(this.#sizeKey(displayed)) : undefined;
    const geometry = this.#historyGeometry(view);
    const history: HistoryViewport = {
      view,
      seq: undefined,
      total: 0,
      lines: new Map(),
      screen: frame ? activeRows(frame) : [],
      ...(frame ? { screenCols: frame.cols, screenWrapped: frame.alternate ? frame.alternateWrapped : frame.normalWrapped } : {}),
      offset: Math.max(1, initialLines),
      loading: new Map(),
    };
    this.#history = history;
    this.#panel.cancelSessionDrag();
    this.#clearSessionSelection();
    view.flushRelay();
    this.#emit({ type: "history", sessionId: view.sessionId, action: "open" });
    void (async () => {
      const link = this.#displayedLink();
      // The bottom of the range is the screen as it is now.
      if (link?.screenSnapshot && link.client.snapshot) {
        try {
          const snapshot = await link.client.snapshot(view.sessionId);
          if (this.#history === history) {
            history.screen = activeRows(snapshot.frame);
            history.screenCols = snapshot.frame.cols;
            history.screenWrapped = snapshot.frame.alternate ? snapshot.frame.alternateWrapped : snapshot.frame.normalWrapped;
          }
        } catch {
          /* the last frame stays the bottom */
        }
      }
      await this.#loadHistoryPage(history, undefined, geometry.viewRows * 2);
      if (this.#history !== history) return;
      // The first page decides the range: start one notch above the screen.
      this.#renderHistory(history);
    })();
    this.#renderHistory(history);
  }

  #loadHistoryPage(history: HistoryViewport, beforeLine: number | undefined, count: number): Promise<void> {
    // A page already being read is awaited, never read twice.
    const key = beforeLine ?? -1;
    const pending = history.loading.get(key);
    if (pending !== undefined) return pending;
    const work = this.#readHistoryPage(history, beforeLine, count).finally(() => {
      history.loading.delete(key);
    });
    history.loading.set(key, work);
    return work;
  }

  async #readHistoryPage(history: HistoryViewport, beforeLine: number | undefined, count: number): Promise<void> {
    try {
      const link = this.#displayedLink();
      const sessionId = history.view.sessionId;
      let page: { seq: number; total: number; from: number; lines: readonly string[] } | undefined;
      if (link?.screenSnapshot && typeof link.client.readHistory === "function") {
        page = await link.client.readHistory(sessionId, {
          count: Math.min(1_000, Math.max(1, count)),
          ...(beforeLine !== undefined ? { beforeLine } : {}),
          ...(history.seq !== undefined ? { atSeq: history.seq } : {}),
        });
      } else {
        // Older host: the history is rendered here, once, from the retained bytes.
        if (history.local === undefined) {
          const replay = await history.view.active?.client.readOutput(sessionId, 0, NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS);
          if (replay === undefined) return;
          const { cols, rows } = this.#historyGeometry(history.view);
          const render = new LocalHistoryRender(await loadHeadlessTerminal(), cols, rows);
          await render.feed(retainedText(replay), replay.latestSeq);
          if (this.#history !== history) {
            render.dispose();
            return;
          }
          history.local = render;
        }
        page = history.local.page(beforeLine, count);
      }
      if (this.#history !== history || page === undefined) return;
      if (history.seq !== undefined && page.seq !== history.seq) history.lines.clear();
      history.seq = page.seq;
      history.total = page.total;
      page.lines.forEach((line, i) => history.lines.set(page!.from + i, line));
    } catch {
      /* the rows stay on their placeholder; the next move asks again */
    }
  }

  /** Paint the viewport: history and screen lines, footer on the last row. */
  #renderHistory(history: HistoryViewport): void {
    const view = history.view;
    if (this.#history !== history || this.#view !== view) return;
    const { rows, cols, viewRows } = this.#historyGeometry(view);
    const screen = history.screen;
    const span = history.total + screen.length;
    const maxOffset = Math.max(1, span - viewRows);
    const offset = Math.max(1, Math.min(history.offset, maxOffset));
    // The range is known once a first page came back: moves stay inside it.
    if (history.seq !== undefined) history.offset = offset;
    const end = span - offset;
    const start = end - viewRows;
    const lines: Array<string | undefined> = [];
    const wrapped: boolean[] = [];
    const uncertainLineEnd: Array<number | undefined> = [];
    let missingBefore: number | undefined;
    for (let i = start; i < end; i += 1) {
      wrapped.push(i >= history.total
        ? i > history.total && history.screenCols === cols && history.screenWrapped?.[i - history.total] === true
        : i > 0 && history.local?.cols === cols && history.local.isWrapped(i));
      // Host pages omit wrap flags. The first screen row belongs to a separate
      // capture, so its flag cannot establish a boundary with the history page.
      const nextHard = i >= history.total
        ? history.screenCols === cols && history.screenWrapped?.[i + 1 - history.total] === false
        : i + 1 < history.total && history.local?.cols === cols && !history.local.isWrapped(i + 1);
      const sourceCols = i < history.total ? history.local?.cols ?? history.screenCols : history.screenCols;
      uncertainLineEnd.push(nextHard ? undefined : Math.min(cols, sourceCols ?? cols));
      if (i < 0) lines.push("\x1b[K");
      else if (i >= history.total) lines.push(screen[i - history.total] ?? "\x1b[K");
      else {
        const line = history.lines.get(i);
        if (line === undefined) missingBefore = Math.max(missingBefore ?? 0, i + 1);
        lines.push(line);
      }
    }
    history.uncertainLineEnd = uncertainLineEnd;
    const first = Math.max(1, start + 1);
    view.paintOverlay(
      historyViewportFrame({
        lines,
        wrapped,
        rows,
        cols,
        loading: this.#t("station.history.loading"),
        footer: this.#t(history.linkMayBeCut ? "station.history.linkMayBeCut" : "station.history.footer", {
          from: first.toLocaleString(this.#locale),
          to: Math.max(first, end).toLocaleString(this.#locale),
          total: span.toLocaleString(this.#locale),
        }),
      }),
    );
    // A page that arrives during a drag repaints the rows: highlight them again.
    if (this.#selection?.moved === true) {
      const frame = this.#bar?.setSessionSelection?.(this.#selection.sel);
      if (frame) this.#stdout.write(frame);
    }
    if (missingBefore !== undefined) {
      const before = Math.min(history.total, missingBefore + viewRows);
      void this.#loadHistoryPage(history, before, viewRows * 3).then(() => this.#renderHistory(history));
    }
  }

  /** Move the viewport: a selection belongs to the lines that were shown. */
  #moveHistory(history: HistoryViewport): void {
    history.linkMayBeCut = false;
    this.#panel.cancelSessionDrag();
    this.#clearSessionSelection();
    this.#renderHistory(history);
  }

  #discardHistory(history: HistoryViewport): void {
    this.#panel.cancelSessionDrag();
    this.#clearSessionSelection();
    this.#history = undefined;
    history.local?.dispose();
  }

  /** Close the viewport: the current screen comes back in one paint, then live. */
  #closeHistory(): void {
    const history = this.#history;
    if (history === undefined) return;
    this.#discardHistory(history);
    this.#catchUpPending = true;
    this.#emit({ type: "history", sessionId: history.view.sessionId, action: "close" });
    this.#wakeLoop();
  }

  /**
   * Explicit command: the whole history goes to the outer terminal scrollback
   * (pushed out through a two-row region at the top), then the screen is
   * repainted. Only on request: a click never does this.
   */
  async #pourHistory(history: HistoryViewport): Promise<void> {
    for (let guard = 0; guard < 64 && this.#history === history; guard += 1) {
      let before: number | undefined;
      for (let i = history.total - 1; i >= 0; i -= 1) {
        if (!history.lines.has(i)) {
          before = i + 1;
          break;
        }
      }
      if (before === undefined && history.seq !== undefined) break;
      await this.#loadHistoryPage(history, before, 1_000);
    }
    if (this.#history !== history) return;
    const lines: string[] = [];
    for (let i = 0; i < history.total; i += 1) lines.push(history.lines.get(i) ?? "\x1b[K");
    let out = "\x1b[?2026h\x1b[0m\x1b[1;2r\x1b[1;1H";
    for (const line of lines) out += `\x1b[2K${line}\r\n`;
    out += "\x1b[2K\r\n\x1b[r\x1b[?2026l";
    history.view.paintOverlay(out);
    this.#emit({ type: "history", sessionId: history.view.sessionId, action: "pour", lines: lines.length });
    this.#closeHistory();
    this.#panel.paint();
    this.#bar?.paint(true);
  }

  /** Input while the viewport is open: it scrolls, selects, closes or pours. */
  #historyInput(chunk: Buffer): Buffer {
    const history = this.#history;
    if (history === undefined) return chunk;
    const bytes = history.pendingInput ? Buffer.concat([history.pendingInput, chunk]) : chunk;
    history.pendingInput = undefined;
    history.pendingEscapeAt = undefined;
    // Latin-1 keeps offsets byte-aligned even when the live tail contains UTF-8.
    const input = bytes.toString("latin1");
    let at = 0;
    while (at < bytes.length && this.#history === history) {
      const token = readHistoryViewportInput(input.slice(at));
      if (!token) {
        history.pendingInput = bytes.subarray(at);
        if (/^\x1b{1,2}(?:\[|O)?$/.test(input.slice(at))) {
          history.pendingEscapeAt = this.#runtime.now();
          this.#wakeLoop();
        }
        return bytes.subarray(bytes.length);
      }
      const { command, length } = token;
      const raw = bytes.subarray(at, at + length);
      if (this.#panel.hasPanelFocus() && command.kind !== "mouse" && command.kind !== "focus") {
        this.#dispatchPanelInput(raw);
        if (command.kind === "escape") {
          this.#pendingEscapeAt = undefined;
          this.#applyPanelResult(this.#panel.flushPending(this.#inputContext()));
        }
        at += length;
        continue;
      }
      if (command.kind === "other") {
        this.#closeHistory();
        break;
      }
      at += length;
      const { rows, viewRows } = this.#historyGeometry(history.view);
      if (command.kind === "mouse") {
        if (command.wheel && (command.button & 2) !== 0) continue;
        const geom = this.#panel.geometry();
        const route = routePanelMouse(command, {
          ...geom,
          totalRows: this.#stdout.rows ?? 0,
          open: geom.panelOpen,
          statusBarMarker: this.#panel.statusBarMarker(),
        }, { cliMouseEnabled: false });
        const press = !command.release && (command.button & 32) === 0;
        if (route.zone !== "cli") {
          this.#dispatchPanelInput(raw);
        } else if (command.wheel) {
          if (press) this.#scrollHistory(history, (command.button & 1) === 0 ? -HISTORY_WHEEL_LINES : HISTORY_WHEEL_LINES);
        } else if (press && command.y === rows && isOuterColInChild(geom, command.x)) {
          this.#panel.cancelSessionDrag(true);
          this.#closeHistory();
        } else if (!press || (command.y < rows && (command.button & 3) === 0)) {
          this.#dispatchPanelInput(raw);
        }
      } else if (command.kind === "scroll" || command.kind === "page") {
        this.#scrollHistory(history, command.kind === "scroll" ? command.lines : command.pages * Math.max(1, viewRows - 1));
      } else if (command.kind === "top") {
        history.offset = Number.MAX_SAFE_INTEGER;
        this.#moveHistory(history);
      } else if (command.kind === "escape") {
        // Reports already arriving with the closing Escape belong to history.
        for (;;) {
          const next = readHistoryViewportInput(input.slice(at));
          if (next?.command.kind !== "mouse") break;
          const { button, release, wheel } = next.command;
          if (!wheel && (button & 32) === 0) {
            this.#panel.cancelSessionDrag(true);
            if (release) this.#dispatchPanelInput(bytes.subarray(at, at + next.length));
          }
          at += next.length;
        }
        this.#closeHistory();
      } else if (command.kind === "close") {
        this.#closeHistory();
      } else if (command.kind === "pour") {
        void this.#pourHistory(history);
      } else if (command.kind === "focus") {
        this.#observeOuterFocus(raw);
        this.#dispatchPanelInput(raw);
      }
    }
    return bytes.subarray(at);
  }

  #scrollHistory(history: HistoryViewport, lines: number): void {
    history.offset -= lines;
    if (history.offset <= 0) this.#closeHistory();
    else this.#moveHistory(history);
  }

  #delegatedTranscript(parentId: string, childId: string, child: RightPanelDelegatedChild | undefined): TranscriptTarget | undefined {
    const registry = loadRegistry(this.#options.panel?.snapshotOptions?.registryPath);
    if (registry.state !== "ok" || !child) return undefined;
    const entries = registry.entries;
    const worker = entries.find((entry) => entry.id === childId);
    if (worker?.convId) return { tool: worker.tool, cwd: worker.cwd, conversationId: worker.convId };
    if (child.tool !== "claude" || child.origin !== "h2a-subagent") return undefined;
    const parents = entries.filter((entry) => entry.tmuxSession === parentId && entry.convId);
    const parent = parents[0];
    if (!parent?.convId || !parents.every((entry) => entry.cwd === parent.cwd && entry.convId === parent.convId)) return undefined;
    return { tool: "claude", cwd: parent.cwd, conversationId: childId, parentConversationId: parent.convId };
  }

  /** A decision row's action, typed by pane-core, run through the host ports; a refusal says why nothing opened. */
  #runDecision(row: Partial<RightPanelSnapshot["decisions"][number]>): void {
    const real = (path: string): string | undefined => { try { return realpathSync(path); } catch { return undefined; } };
    const root = row.journalOfRecord ? real(dirname(row.journalOfRecord)) : undefined;
    // Checked again at the click: a row of a failed or unknown session is no live asker.
    const live = this.#rawSnapshot?.workspaces.some((ws) => ws.sessions.some((session) =>
      session.id === row.sessionId && session.status !== "failed" && session.status !== "unknown"));
    const hosts = ((this.#options.panel?.env ?? process.env).H2A_PANE_DOSSIER_HOSTS ?? "").split(",")
      .map((host) => host.trim().toLowerCase()).filter(Boolean);
    // A question keeps its asker as the target: `chat:` is a link the pane cannot
    // open, so reading it first would answer a question with `unresolved-ref`.
    const run = runDecisionAction(decisionTargetOf(
      { ref: row.kind === "question" ? undefined : row.dossierLink, question: row.kind === "question", liveAsker: live ? row.sessionId : undefined },
      { roots: root ? [root] : [], hosts: ["claude.ai", ...hosts], realpath: real },
    ), {
      view: (path) => {
        const text = readMarkdownDocument(path);
        if (text !== undefined) this.#showTranscript(`markdown:${path}`, undefined, text);
        return text !== undefined;
      },
      open: (url) => { try { return this.#runtime.openLink?.(url) ?? false; } catch { return false; } },
      focus: (sessionRef) => this.#requestActivation(sessionRef, false),
    });
    this.#emit({ type: "decision-action", ...run });
    if (run.outcome !== "refused") return;
    const fr = this.#locale.startsWith("fr");
    this.#showCard([run.reason === "no-target" ? (fr ? "Rien à ouvrir pour cette ligne" : "Nothing to open for this row")
      : `${fr ? "Refusé" : "Refused"}: ${run.reason} · ${singleLine(row.dossierLink ?? row.title ?? "")}`], this.#t("station.card.dismiss"));
  }

  #showTranscript(id: string, target: TranscriptTarget | undefined, document?: string): void {
    if (this.#ended) return;
    this.#clearSessionSelection();
    if (this.#transcript?.id === id && (!target || !("process" in target) ||
        (this.#transcript.reader?.target && "process" in this.#transcript.reader.target &&
          this.#transcript.reader.target.process.startTimeTicks === target.process.startTimeTicks))) return;
    this.#transcript?.dispose();
    if (this.#history) this.#discardHistory(this.#history);
    this.#launch = undefined;
    this.#panel.setOverlay(undefined);
    const options = this.#options.panel?.snapshotOptions;
    const fr = this.#locale.startsWith("fr");
    const messages = document !== undefined ? [document] : undefined;
    this.#transcript = new UnmanagedTranscriptView(
      id,
      messages ? { refresh: () => ({ messages, positions: [0], reason: "" }) } : target ? new UnmanagedTranscript(target, {
        home: options?.home ?? homedir(),
        env: options?.env ?? this.#options.panel?.env ?? process.env,
        peers: this.#rawSnapshot?.workspaces.flatMap((workspace) => workspace.sessions.flatMap((row) => row.unmanagedProcess ? [row.unmanagedProcess] : [])) ?? [],
      }) : undefined,
      "no verified process or conversation for this row",
      messages ? `${fr ? "Lecture seule" : "Read-only"} · ${id.slice("markdown:".length)}`
        : fr ? "Lecture seule · aucun terminal géré par h2a" : "Read-only · no h2a-managed terminal",
      messages ? (fr ? "PgDn / molette bas : suite · Échap : retour" : "PgDn / wheel down: next · Esc: back")
        : fr ? "PgUp / molette haut : anciens · Échap : retour" : "PgUp / wheel up: older · Esc: back",
      (frame) => { if (!this.#ended) this.#stdout.write(frame); },
      messages !== undefined,
    );
    this.#redecorate();
    this.#refreshTranscript(true);
    this.#wakeLoop();
  }

  #refreshTranscript(force = false): void {
    const transcript = this.#transcript;
    const now = this.#runtime.now();
    if (!transcript || (!force && now < this.#transcriptNextPoll)) return;
    // Keep the cells stable until a drag finishes.
    if (!force && this.#selection?.dragging) return;
    this.#transcriptNextPoll = now + 250;
    const geom = this.#panel.geometry(this.#stdout.columns ?? 80, this.#stdout.rows ?? 24);
    transcript.refresh({ startCol: geom.childStartCol || 1, startRow: 1, cols: geom.childCols, rows: geom.childRows }, now, force);
  }

  #scrollTranscript(lines: number): void {
    if (!this.#transcript) return;
    this.#clearSessionSelection();
    this.#transcript.scroll(lines);
    this.#refreshTranscript(true);
  }

  #closeTranscript(): void {
    const transcript = this.#transcript;
    if (!transcript) return;
    this.#activationVersion += 1;
    this.#selection = undefined;
    this.#transcript = undefined;
    transcript.dispose();
    const view = this.#liveView();
    if (view) {
      this.#catchUpPending = true;
      view.sendChildResize();
    } else {
      const geom = this.#panel.geometry(this.#stdout.columns ?? 80, this.#stdout.rows ?? 24);
      let clear = "\x1b[?6l\x1b[0m";
      for (let row = 1; row <= geom.childRows; row += 1) {
        clear += `\x1b[${row};${geom.childStartCol || 1}H\x1b[${geom.childCols}X`;
      }
      this.#stdout.write(clear + "\x1b[?25h");
    }
    this.#redecorate();
    this.#wakeLoop();
  }

  // --- following the displayed session -------------------------------------------

  /** The displayed session is over for this station: card, never an exit. */
  async #cardOnDisplayed(kind: StationCardKind, text: string): Promise<void> {
    const view = this.#view;
    if (!view) return;
    if (this.#launch?.view === view) this.#launch = undefined;
    if (this.#history?.view === view) this.#discardHistory(this.#history);
    const sessionId = view.sessionId;
    view.detached = true;
    view.terminalEnded = true;
    view.flushRelay();
    view.leaveForSwitch();
    this.#stdout.write(
      `${STATION_MOTION_OFF}\r\n[h2a] ${text}\r\n[h2a] ${this.#t("station.card.selectAnother")}\r\n`,
    );
    const current = view.active;
    view.active = undefined;
    if (current !== undefined && kind !== "controlled-elsewhere") {
      await current.client.releaseController(current.lease).catch(() => {});
    }
    this.#heldPress = undefined;
    this.#pendingLoss = undefined;
    view.dispose();
    this.#bar = undefined;
    this.#emit({ type: "card", kind, sessionId, text });
    // S2 D2: the end card of a relaunched-able session offers the relaunch.
    if (kind === "ended") {
      // The plan is re-read first: the session just ended, so no snapshot
      // taken before is allowed to decide whether it is relaunchable.
      await this.#refresher.maybeRefresh(true);
      const row = this.#rawSnapshot?.workspaces
        .flatMap((workspace) => workspace.restorable ?? [])
        .find((candidate) => candidate.relaunch?.name === sessionId);
      // NB-15: no end offer while a file entry already relaunches this
      // session (a hard relaunch stops the old PTY before its own issue):
      // the offer would double the in-flight relaunch.
      if (row?.relaunch && !this.#fileTargetsSession(sessionId)) {
        this.#showCard(
          [text, this.#t("station.confirm.relaunch", { session: row.label })],
          this.#t("station.confirm.prompt"),
          () => {
            this.#humanActivatedLine = true;
            this.#enqueueRowRelaunch(row);
          },
        );
        this.#panel.paint();
        this.#redecorate();
        void this.#refresher.maybeRefresh(true);
        return;
      }
    }
    this.#panel.paint();
    this.#redecorate();
    void this.#refresher.maybeRefresh(true);
  }

  async #afterState(
    view: NativeSessionView,
    state: NativeTerminalSessionState,
    lease: NativeTerminalControllerLease,
  ): Promise<boolean> {
    if (view.controllerChanged(state, lease)) {
      await this.#cardOnDisplayed(
        state.status === "exited" ? "ended" : "controlled-elsewhere",
        state.status === "exited"
          ? this.#endedText(this.#sessionLabel(view.sessionId), state)
          : this.#refusalText(view.sessionId, "controlled-elsewhere", state),
      );
      return true;
    }
    if (state.status === "exited") {
      this.#logCrash(
        sessionExitCrashEntry(state, { sessionId: view.sessionId, detail: "session exited in station" }),
      );
      await this.#cardOnDisplayed("ended", this.#endedText(this.#sessionLabel(view.sessionId), state));
      return true;
    }
    return false;
  }

  async #follow(view: NativeSessionView): Promise<void> {
    const current = view.active;
    if (current === undefined) return;
    if (this.#launch?.view === view || this.#history?.view === view) return;
    try {
      if (this.#catchUpPending) {
        // Subject 2: the first read of a view is the current screen only.
        if ((await this.#firstPaint(view, current)) === "done") {
          void this.#refresher.maybeRefresh();
          if (!this.#ended && this.#view === view) await view.statusBar.probe(false);
          this.#idlePollMs = IDLE_POLL_MIN_MS;
          return;
        }
        // Older host: the retained bytes from the start rebuild the screen.
        view.seq = 0;
      }
      const endSub = this.#subscribeEnd();
      let readRace:
        | { aborted: false; replay: Awaited<ReturnType<typeof current.client.readOutput>> }
        | { aborted: true };
      try {
        readRace = await Promise.race([
          current.client
            .readOutput(
              view.sessionId,
              view.seq,
              NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS,
            )
            .then((replay) => ({ aborted: false as const, replay })),
          endSub.promise.then(() => ({ aborted: true as const })),
        ]);
      } finally {
        endSub.unsubscribe();
      }
      if (readRace.aborted || this.#ended || this.#view !== view || this.#transcript) return;
      const replay = readRace.replay;
      // Retained bytes repainted at a switch (or after a gap) are a catch-up:
      // queries and one-shot side effects are filtered. Live output never is.
      const catchUp = this.#catchUpPending || (replay.gap !== null && replay.gap !== undefined);
      const firstRead = this.#catchUpPending;
      this.#catchUpPending = false;
      // Subject 2 on an older host: the retained bytes are rebuilt here into
      // the current screen, painted in place (no history, nothing scrolls).
      let frame: ScreenFrame | undefined;
      if (firstRead) {
        const rows = view.statusBar.childRows() ?? this.#stdout.rows ?? 24;
        const cols = this.#panel.childCols(this.#stdout.columns ?? 0) || (this.#stdout.columns ?? 80);
        frame = await frameFromRetained(
          retainedText(replay),
          replay.latestSeq,
          cols,
          rows,
          () => Boolean(this.#ended) || this.#view !== view,
          await loadHeadlessTerminal(),
        ).catch(() => undefined);
      }
      if (this.#ended || this.#view !== view || this.#transcript) return;
      if (frame !== undefined) this.#paintExact(view, frame);
      else view.feedReplay(replay, { catchUp });
      this.#flushPanelEscape();
      void this.#refresher.maybeRefresh();
      await view.statusBar.probe(false);
      view.seq = replay.latestSeq;
      this.#idlePollMs =
        replay.chunks.length === 0
          ? Math.min(IDLE_POLL_MAX_MS, this.#idlePollMs * 2)
          : IDLE_POLL_MIN_MS;
      if (replay.state !== undefined) {
        this.#statePollMs = STATE_POLL_MS;
        this.#nextStatePollAt = this.#runtime.now() + this.#statePollMs;
        await this.#afterState(view, replay.state, current.lease);
      } else if (this.#runtime.now() >= this.#nextStatePollAt) {
        let state: NativeTerminalSessionState | undefined;
        try {
          state = await current.client.state(view.sessionId);
          this.#statePollMs = STATE_POLL_MS;
        } catch (stateError) {
          if (!isStateRequestTimeout(stateError)) throw stateError;
          this.#statePollMs = Math.min(STATE_POLL_MAX_MS, this.#statePollMs * 2);
        }
        this.#nextStatePollAt = this.#runtime.now() + this.#statePollMs;
        if (state !== undefined) await this.#afterState(view, state, current.lease);
      }
    } catch (error) {
      if (this.#ended || this.#view !== view) return;
      if (isDefinitiveNativeTerminalAbsence(error)) {
        this.#logCrash(
          sessionExitCrashEntry(
            { exit: null, stopSignal: null },
            { sessionId: view.sessionId, reason: "definitive-absence", detail: "session proven absent in station" },
          ),
        );
        await this.#cardOnDisplayed(
          "disappeared",
          this.#t("station.card.disappeared", { session: this.#sessionLabel(view.sessionId) }),
        );
        return;
      }
      view.markTransportFailure(current, error);
      await this.#settleLoss(view);
    }
  }

  /** A stale lease (takeover or stop) ends the view on a card. */
  async #settleLoss(view: NativeSessionView): Promise<void> {
    const loss = this.#pendingLoss;
    if (loss === undefined || !view.terminalEnded) return;
    this.#pendingLoss = undefined;
    let state = loss.state;
    if (state === undefined) {
      const link = this.#displayed ? this.#links.get(this.#displayed.socketPath) : undefined;
      try {
        state = await link?.client.state(view.sessionId);
      } catch {
        state = undefined;
      }
    }
    if (state?.status === "exited") {
      await this.#cardOnDisplayed("ended", this.#endedText(this.#sessionLabel(view.sessionId), state));
      return;
    }
    await this.#cardOnDisplayed(
      "controlled-elsewhere",
      this.#refusalText(view.sessionId, "controlled-elsewhere", state),
    );
  }

  async #replacedOnReconnect(view: NativeSessionView, session: string): Promise<true> {
    const dropped = view.purgePendingInput();
    if (dropped > 0) this.#emit({ type: "input-purged", bytes: dropped, reason: "transition" });
    await this.#cardOnDisplayed("disappeared", this.#t("station.card.replaced", { session }));
    return true;
  }

  /** One reconnection attempt; the loop paces the next one. */
  async #reconnect(view: NativeSessionView): Promise<boolean> {
    const displayed = this.#displayed;
    if (!displayed) return false;
    const startedAt = view.interruptedAt ?? this.#runtime.now();
    const cause =
      view.transportFailure instanceof Error
        ? view.transportFailure.message
        : view.transportFailure !== undefined
          ? String(view.transportFailure)
          : "connection interrupted";
    const reason =
      view.transportFailure instanceof NativeTerminalRequestTimeoutError
        ? `timeout:${view.transportFailure.operation}`
        : "transport-interrupted";
    view.closeActive();
    this.#dropLink(displayed.socketPath);
    await view.statusBar.probe(false, "reconnecting");
    const session = this.#sessionLabel(view.sessionId);
    try {
      // New inventory: the owner endpoint may have been replaced.
      const owner = await this.#resolveOwner(view.sessionId, true, true);
      if (owner.state === "absent") {
        await this.#cardOnDisplayed("disappeared", this.#t("station.card.disappeared", { session }));
        return true;
      }
      if (owner.state !== "found") throw new Error(`owner ${owner.state}`);
      if (owner.socketPath !== displayed.socketPath || !sameSessionIdentity(owner.session, displayed)) {
        return this.#replacedOnReconnect(view, session);
      }
      const link = await this.#link(owner.socketPath);
      const state = await link.client.state(view.sessionId);
      if (!sameSessionIdentity(state, displayed)) return this.#replacedOnReconnect(view, session);
      if (state.status === "exited") {
        this.#logCrash(
          sessionExitCrashEntry(state, {
            sessionId: view.sessionId,
            detail: `session exited during reconnect (${cause})`,
          }),
        );
        await this.#cardOnDisplayed("ended", this.#endedText(session, state));
        return true;
      }
      // Never by force: a reconnection must not take the session back.
      const lease = await link.client.acquireController(view.sessionId, this.#controllerId, "human", {
        ...(this.#isTtyResponder() ? { terminalResponder: true } : {}),
        pid: this.#pid,
        tty: this.#tty,
      });
      if (!sameSessionIdentity(lease, displayed)) {
        await link.client.releaseController(lease).catch(() => {});
        return this.#replacedOnReconnect(view, session);
      }
      await view.attachLease({ client: this.#viewClient(link), lease }, () => {
        view.enableOuterMouse();
        this.#panel.paint();
        void this.#refresher.maybeRefresh(true);
      });
      view.interruptedAt = undefined;
      this.#inputClosedUntilReconnect = false;
      this.#reconnectDelayMs = RECONNECT_MIN_MS;
      this.#idlePollMs = IDLE_POLL_MIN_MS;
      this.#nextStatePollAt = this.#runtime.now() + STATE_POLL_MS;
      await this.#reacquireGuards(link);
      this.#logCrash({
        event: "reconnect",
        sessionId: view.sessionId,
        instanceId: state.generation,
        reason,
        durationMs: Math.max(0, this.#runtime.now() - startedAt),
        detail: `station reconnected (${cause})`,
      });
      this.#emit({ type: "reconnected", sessionId: view.sessionId });
      this.#redecorate();
      return true;
    } catch (error) {
      if (isAlreadyControlled(error)) {
        this.#logCrash({
          event: "refusal",
          sessionId: view.sessionId,
          reason: "already-has-controller",
          detail: error instanceof Error ? error.message : String(error),
        });
        let state: NativeTerminalSessionState | undefined;
        try {
          state = await this.#links.get(displayed.socketPath)?.client.state(view.sessionId);
        } catch {
          state = undefined;
        }
        await this.#cardOnDisplayed(
          "controlled-elsewhere",
          this.#refusalText(view.sessionId, "controlled-elsewhere", state),
        );
        return true;
      }
      if (isDefinitiveNativeTerminalAbsence(error) && isHostAnswer(error)) {
        await this.#cardOnDisplayed("disappeared", this.#t("station.card.disappeared", { session }));
        return true;
      }
      if (!isHostAnswer(error)) this.#dropLink(displayed.socketPath);
      this.#reconnectDelayMs = Math.min(RECONNECT_MAX_MS, this.#reconnectDelayMs * 2);
      return false;
    }
  }

  // --- lifecycle ----------------------------------------------------------------

  /**
   * ARCH.md §1 L3.4: subscribe to station end with explicit unsubscribe so
   * repeated `readOutput` waits in `#follow` never accumulate leaked listeners.
   */
  #subscribeEnd(): { promise: Promise<void>; unsubscribe: () => void } {
    if (this.#ended) {
      return { promise: Promise.resolve(), unsubscribe: () => {} };
    }
    let done: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
      done = (): void => {
        if (done !== undefined) this.#endWaiters.delete(done);
        resolve();
      };
      this.#endWaiters.add(done);
    });
    return {
      promise,
      unsubscribe: () => {
        if (done !== undefined) {
          this.#endWaiters.delete(done);
          done = undefined;
        }
      },
    };
  }

  #end(reason: "detach" | "stdin-end" | "terminate"): void {
    if (this.#ended) return;
    this.#ended = reason;
    // #793: fail closed — a later settlement must not reopen the station.
    this.#gate = "frozen";
    for (const waiter of [...this.#endWaiters]) waiter();
    this.#endWaiters.clear();
    this.#sentinelWaiter?.();
    this.#wakeLoop();
  }

  /** Persisted session, else the most recent of the first group, then the rest. */
  /**
   * S6 step 4: one notice per foreign (pid, tty) pair holding sessions in the
   * first inventory. Own pair excluded. Read-only: takes no lock, no lease.
   */
  #noticeOtherControllers(): void {
    const inventory = this.#inventory;
    if (inventory === undefined) return;
    const pairs = new Map<string, { count: number; pid: string; tty: string }>();
    for (const session of inventory.sessions) {
      const holder = session.controller;
      if (holder === undefined || holder === null) continue;
      if (holder.pid === this.#pid && holder.tty === this.#tty) continue;
      const pid = holder.pid === null ? "unknown" : String(holder.pid);
      const key = `${pid} ${holder.tty}`;
      const known = pairs.get(key);
      if (known !== undefined) known.count += 1;
      else pairs.set(key, { count: 1, pid, tty: holder.tty });
    }
    const ordered = [...pairs.values()].sort(
      (a, b) => a.tty.localeCompare(b.tty, "en") || a.pid.localeCompare(b.pid, "en"),
    );
    for (const pair of ordered) {
      this.#emit({ type: "notice", key: "station.notice.otherController" });
      this.#stdout.write(
        `[h2a] ${this.#t("station.notice.otherController", { count: pair.count, tty: pair.tty, pid: pair.pid })}\r\n`,
      );
    }
  }

  #initialCandidates(snapshot: RightPanelSnapshot, preferredTabKey?: string): string[] {
    const candidates: string[] = [];
    const openWorkspaces = snapshot.workspaces.filter((w) => w.open !== false);
    const live = new Set(
      openWorkspaces.flatMap((w) =>
        w.sessions.filter((s) => !s.unmanaged && !isUnmanagedSessionId(s.id) && !s.stoppedByOwner).map((s) => s.id),
      ),
    );
    const push = (id: string | undefined): void => {
      if (id !== undefined && live.has(id) && !candidates.includes(id)) candidates.push(id);
    };
    const activeTab = this.#state.activeTab;
    if (activeTab !== undefined) {
      const rememberedWs = openWorkspaces.find((w) =>
        matchesRememberedGroup(activeTab, workspaceKeyOf(w), w.title),
      );
      if (rememberedWs !== undefined) {
        push(rememberedSessionForGroup(this.#state, workspaceKeyOf(rememberedWs), rememberedWs.title));
      } else {
        push(this.#state.lastSessionByTab[activeTab]);
      }
    }
    // S2: the bridge group opens on its tab: that tab's sessions lead.
    const matchesPreferred = (workspace: RightPanelWorkspace): boolean =>
      preferredTabKey !== undefined &&
      matchesRememberedGroup(preferredTabKey, workspaceKeyOf(workspace), workspace.title);
    const ordered =
      preferredTabKey !== undefined
        ? [
            ...openWorkspaces.filter(matchesPreferred),
            ...openWorkspaces.filter((workspace) => !matchesPreferred(workspace)),
          ]
        : openWorkspaces;
    for (const workspace of ordered) {
      const byRecency = [...workspace.sessions].sort(
        (a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || a.id.localeCompare(b.id, "en"),
      );
      for (const session of byRecency) push(session.id);
    }
    return candidates;
  }

  #buildPanel(): void {
    const options = this.#options.panel;
    const env = options?.env ?? process.env;
    let config: ReturnType<typeof readRemoteConfig> | undefined;
    try {
      config = options?.snapshotOptions?.config ?? readRemoteConfig(this.#panelConfigPath());
    } catch {
      config = undefined;
    }
    const layoutCfg = normalizeLayoutConfig(config?.layout);
    const hasConfiguredLocalGroups = layoutCfg.groups.some((g) => !g.remote);
    this.#consultationMode = this.#options.lazy === true && hasConfiguredLocalGroups;
    this.#snapshotCache =
      options?.snapshotOptions?.snapshotCache ??
      new PartitionedSnapshotCache(
        this.#options.statePath !== undefined
          ? {
              filePath: join(dirname(this.#options.statePath), "station-snapshot-cache.json"),
              writeIntervalMs: Number(env.H2A_STATION_SNAPSHOT_CACHE_WRITE_INTERVAL_MS),
            }
          : {},
      );
    const panelSide = options?.side ?? resolvePanelSide(config);
    const initial =
      (this.#consultationMode ? this.#quickInitialPortfolioSnapshot() : undefined) ??
      buildRightPanelSnapshot({ groups: [], decisions: [], degraded: true });
    if (this.#consultationMode) {
      this.#rawSnapshot = initial;
    }
    const explicitWidth = options?.width ?? explicitRightPanelWidth(env, config);
    const stdout = this.#stdout;
    const started = (): boolean => this.#started;
    this.#panel = new RightPanelController({
      stdout: {
        get columns() {
          return stdout.columns;
        },
        get rows() {
          return stdout.rows;
        },
        write: (chunk: string) => (started() ? stdout.write(chunk) : true),
      },
      snapshot: initial,
      side: panelSide,
      // An explicit width (option, environment, configuration) is fixed.
      // Otherwise the panel takes a bounded share of the terminal, unless a
      // width was chosen by hand in an earlier run.
      ...(explicitWidth !== undefined ? { width: explicitWidth } : { autoWidth: true }),
      ...(explicitWidth === undefined && this.#state.panelWidth !== undefined
        ? { userWidth: this.#state.panelWidth }
        : {}),
      ...(this.#state.bottomPercent !== undefined
        ? { bottomPercent: this.#state.bottomPercent }
        : {}),
      resizable: true,
      clickActivates: true,
      groupRestorable: true,
      showPortfolios: true,
      consultationMode: this.#consultationMode,
      env,
      /* QA-5 inc 8: the pane sweeps the root its own snapshots read. */
      webjobsRoot: resolvePanelH2aRoot(
        options?.snapshotOptions?.home ?? homedir(),
        options?.snapshotOptions?.h2aRoot ?? env.H2A_ROOT,
      ),
      labels: {
        hints: [
          this.#t("station.hint.session"),
          this.#t("station.hint.sessionShort"),
          this.#t("station.hint.sessionMin"),
          this.#t("station.hint.sessionTiny"),
          this.#t("station.hint.click"),
          this.#t("station.hint.expand"),
          this.#t("station.hint.width"),
          this.#t("station.hint.keyboard"),
          this.#t("station.hint.quit"),
        ],
        archivedHeader: (count, groups) =>
          this.#t("station.restorable.archivedHeader", { count, groups }),
        portfoliosHeader: this.#t("station.portfolios.header"),
      },
      onOpen: () => {
        const updated = this.#refresher?.markCurrentDecisionsSeen();
        if (updated) this.#applySnapshot(updated);
      },
      restoreChildState: () => this.#bar?.restoreChildStateSequence() ?? "",
      isStatusBarActive: () => this.#bar?.isActive() ?? false,
      onSelectionChange: () => {
        this.#bar?.paint(false);
      },
    });
    this.#trackCache =
      options?.snapshotOptions?.trackCache ?? new TrackJournalCache({ env, signal: this.#backgroundReads.signal });
    this.#refresher = new RightPanelSnapshotRefresher({
      currentSessionId: () => this.#displayed?.id,
      initialSnapshot: initial,
      now: () => this.#runtime.now(),
      minIntervalMs: options?.refreshIntervalMs ?? 1_000,
      load: (seen) => this.#loadSnapshot(seen),
      onUpdate: (next) => this.#applySnapshot(next),
    });
  }

  async run(): Promise<number> {
    if (this.#options.statePath !== undefined) {
      this.#state = readStationState(this.#options.statePath).state;
    }
    this.#buildPanel();
    // Baseline of the config identity: a later edit forces one reload.
    this.#refreshOnConfigChange();

    const shellSeed = this.#quickInitialPortfolioSnapshot();
    this.#initialRefreshDone = false;
    const initialRefresh = this.#refresher.maybeRefresh(true) ?? Promise.resolve(this.#refresher.getSnapshot());
    this.#initialRefreshPromise = initialRefresh;
    let initialDone = false;
    void initialRefresh.finally(() => {
      initialDone = true;
      this.#initialRefreshDone = true;
    });
    if (this.#consultationMode && shellSeed !== undefined) {
      // Read-only lazy consultation mode: never stall startup waiting for slow
      // hosts; paint the configured groups & pinned sessions immediately and
      // let native inventory merge live status indicators asynchronously.
    } else if (shellSeed !== undefined) {
      // ARCH.md §1 L3.2: paint clickable local shell immediately (at most 15 ms
      // grace for instant in-memory mocks) so slow/silent hosts never stall
      // interactive readiness beyond 1 s.
      await Promise.race([
        initialRefresh.then(() => undefined, () => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 15);
          t.unref?.();
        }),
      ]);
    } else {
      // 0-group config (`ARCH.md §1 L3.5`): wait up to 30 ms for fast/empty
      // local state; if hosts are slow or silent, enter the interactive pane
      // immediately so Ctrl-\ and panel interactions stay responsive <= 1 s.
      await Promise.race([
        initialRefresh.then(() => undefined, () => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 30);
          t.unref?.();
        }),
      ]);
    }

    const resolveInitialContext = () => {
      const snapshot = this.#rawSnapshot;
      // S2 & ARCH.md §1 L1.1/L1.2: the bridge group becomes the initial tab
      // (resolved by id before title); without a matching tab the station warns
      // and opens on the remembered tab instead.
      let preferredTabKey: string | undefined;
      if (this.#options.group !== undefined && snapshot) {
        const scoped = this.#resolveScopedGroupKeys(snapshot.workspaces);
        const initialWs =
          scoped && scoped.size > 0
            ? snapshot.workspaces.find((w) => scoped.has(workspaceKeyOf(w)))
            : snapshot.workspaces.find((w) =>
                titleMatches(w.title, this.#options.group as string),
              );
        if (initialWs !== undefined) {
          const initialKey = workspaceKeyOf(initialWs);
          this.#persist(withActiveTab(this.#state, initialKey));
          preferredTabKey = initialKey;
        } else {
          this.#emit({ type: "notice", key: "station.notice.groupUnknown" });
          this.#stdout.write(
            `[h2a] ${this.#t("station.notice.groupUnknown", { group: this.#options.group })}\r\n`,
          );
        }
      }
      const candidates = snapshot ? this.#initialCandidates(snapshot, preferredTabKey) : [];
      const openWorkspaces =
        snapshot?.workspaces.filter((workspace) => workspace.open !== false) ?? [];
      const restorable = openWorkspaces.flatMap((workspace) => workspace.restorable ?? []);
      return { snapshot, candidates, restorable };
    };

    if (initialDone) {
      const { snapshot, candidates, restorable } = resolveInitialContext();
      if (candidates.length === 0 && restorable.length === 0 && (snapshot?.workspaces.length ?? 0) === 0) {
        const key =
          this.#inventory !== undefined && !this.#inventory.complete
            ? "station.refusal.inventoryUnknown"
            : "station.refusal.noSession";
        const reason = this.#inventory?.hosts.find((host) => host.reason)?.reason ?? "unknown";
        this.#emit({ type: "notice", key });
        this.#stdout.write(`[h2a] ${this.#t(key, { reason: singleLine(reason) })}\r\n`);
        this.#closing = true;
        this.#refresher.dispose();
        for (const socketPath of [...this.#links.keys()]) this.#dropLink(socketPath);
        this.#snapshotCache.close();
        return 1;
      }
      // S6 step 4: after the first inventory, say which other terminal holds
      // sessions. A pure read of the published controller states: no lock,
      // no lease, no takeover. A station holding no lease yet is not visible.
      this.#noticeOtherControllers();
    }

    const stdin = this.#stdin;
    let ttyState: TtyState | undefined;
    let uninstallSuspend: (() => void) | undefined;
    let terminated = false;
    const restoreStationTty = (onReset?: (viewReset: boolean) => void, sttyBudgetMs = 120): void => {
      const doReset = (): void => {
        try {
          const view = this.#view;
          // inc5-5 (gap 2): the undo sequences reset the scroll region, which
          // homes the cursor; the closing notice is written AFTER them so that
          // it (and the shell prompt below it) lands on a clean screen.
          if (view && !view.modesSuspended) {
            view.flushRelay();
            view.resetModes();
            onReset?.(true);
          } else {
            this.#stdout.write(this.#stationUndo.compose());
            onReset?.(false);
          }
        } catch {
          // Best effort on teardown.
        }
      };
      if (ttyState) {
        restoreTtyState(ttyState, stdin, doReset, createBoundedSttySpawn(sttyBudgetMs));
      } else {
        doReset();
      }
    };
    const terminate = (): void => {
      if (terminated) return;
      terminated = true;
      this.#ended ??= "terminate";
      for (const waiter of [...this.#endWaiters]) waiter();
      this.#endWaiters.clear();
      this.#closing = true;
      try {
        restoreStationTty();
      } finally {
        stdin.pause();
        // Closing the connections releases every lease this station held.
        for (const socketPath of [...this.#links.keys()]) this.#dropLink(socketPath);
      }
    };
    const onEnd = (): void => this.#end("stdin-end");
    const resize = (): void => {
      const view = this.#liveView();
      view?.sendChildResize();
      view?.statusBar.onResize();
      this.#panel.onResize();
      this.#refreshTranscript(true);
      if (this.#history !== undefined) this.#moveHistory(this.#history);
      view?.saveReset();
    };

    try {
      this.#started = true;
      // Everything h2a puts on the outer terminal is published before it is on.
      this.#stationUndo.set("h2a-hygiene", `${ESC}[4l${ESC}[?6l${ESC}[r${ESC}[0m`);
      this.#stationUndo.set("h2a-mouse", H2A_OUTER_MOUSE_RESET);
      this.#stationUndo.set("h2a-title", STATION_TITLE_POP);
      this.#stationUndo.publish(this.#runtime.saveTerminalReset, true);
      ttyState = enterRawOutputTty(stdin, this.#stdout as TtyStdout);
      if (stdin.isTTY === true || (this.#stdout as { isTTY?: boolean }).isTTY === true) {
        uninstallSuspend = installTtySuspendHandlers({
          state: ttyState,
          stdin,
          stdout: this.#stdout as TtyStdout,
          beforeSuspend: () => {
            const view = this.#liveView();
            const active = view?.active;
            if (active && this.#isTtyResponder()) {
              void active.client.setControllerResponder?.(active.lease, false).catch(() => {});
            }
            try {
              view?.flushRelay();
              const resetSeq =
                (view && !view.modesSuspended
                  ? `${view.statusBar.flushPendingSequence()}${view.statusBar.restoreSequence()}${view.modes.resetSequence({ excludeMouse: false })}`
                  : "") + this.#stationUndo.compose();
              if (resetSeq) this.#stdout.write(resetSeq);
            } catch {
              // Best effort before suspend.
            }
          },
          afterResume: () => {
            this.#stationUndo.publish(this.#runtime.saveTerminalReset, true);
            this.#stdout.write(STATION_TITLE_PUSH);
            const view = this.#liveView();
            if (view) {
              view.modesSuspended = false;
              view.enableOuterMouse();
              this.#panel.paint();
              this.#setTitle();
              void view.statusBar.probe(true, "attached");
              view.saveReset();
              view.sendChildResize();
              const active = view.active;
              if (active && this.#isTtyResponder()) {
                void active.client
                  .setControllerResponder?.(active.lease, true)
                  .then((res) => {
                    if (typeof res?.responderFromSeq === "number") {
                      view.setCatchUpUntilSeq(res.responderFromSeq);
                    }
                  })
                  .catch(() => {});
              }
            } else {
              this.#stdout.write(H2A_OUTER_MOUSE_ENABLE);
              this.#panel.paint();
            }
          },
        });
      }
      stdin.resume();
      stdin.on("data", this.#onInput);
      stdin.on("end", onEnd);
      this.#runtime.onResize(resize);
      this.#runtime.onTerminate?.(terminate);

      this.#stdout.write(STATION_TITLE_PUSH);
      this.#titlePushed = true;

      if (this.#consultationMode && shellSeed !== undefined) {
        this.#stdout.write(`${STATION_CLEAR}${H2A_OUTER_MOUSE_ENABLE}`);
        this.#applySnapshot(shellSeed);
        if (this.#options.group !== undefined) {
          const scoped = this.#resolveScopedGroupKeys(shellSeed.workspaces);
          const initialWs =
            scoped && scoped.size > 0
              ? shellSeed.workspaces.find((w) => scoped.has(workspaceKeyOf(w)))
              : shellSeed.workspaces.find((w) =>
                  titleMatches(w.title, this.#options.group as string),
                );
          if (initialWs !== undefined) {
            this.#panel.selectTabByKey(workspaceKeyOf(initialWs));
          }
        }
        const opened = this.#panel.setOpen(true, { focus: true });
        if (!opened) {
          this.#emit({ type: "notice", key: "station.notice.narrow" });
          this.#stdout.write(
            `[h2a] ${this.#t("station.notice.narrow", { cols: this.#stdout.columns ?? 0 })}\r\n`,
          );
        } else {
          this.#panel.paint();
        }
        this.#openGateAtStartup();
        void initialRefresh.catch(() => {});
      } else {
        // The panel opens at launch when the width allows it, focus on the CLI.
        const opened = this.#panel.setOpen(true, { focus: false });
        if (!opened) {
          this.#emit({ type: "notice", key: "station.notice.narrow" });
          this.#stdout.write(
            `[h2a] ${this.#t("station.notice.narrow", { cols: this.#stdout.columns ?? 0 })}\r\n`,
          );
        }

        if (!initialDone && !this.#ended) {
          // Slow/silent hosts (with configured groups OR 0-group config): paint
          // clickable initial shell right away so clicks and Ctrl-\ work within
          // <= 1 s while native inventory completes asynchronously.
          const seedToPaint =
            shellSeed ??
            buildRightPanelSnapshot({
              currentSessionId: this.#displayed?.id ?? "",
              groups: [],
              decisions: [],
              degraded: false,
              cached: true,
            });
          this.#applySnapshot(seedToPaint);
          if (opened) {
            this.#stdout.write(H2A_OUTER_MOUSE_ENABLE);
            this.#panel.paint();
            this.#openGateAtStartup();
          }
          const endSub = this.#subscribeEnd();
          try {
            await Promise.race([
              initialRefresh.then(() => undefined, () => undefined),
              endSub.promise,
            ]);
          } finally {
            endSub.unsubscribe();
          }
          if (this.#ended) return this.#exitCode;
          const postInit = resolveInitialContext();
          if (
            postInit.candidates.length === 0 &&
            postInit.restorable.length === 0 &&
            (postInit.snapshot?.workspaces.length ?? 0) === 0
          ) {
            const key =
              this.#inventory !== undefined && !this.#inventory.complete
                ? "station.refusal.inventoryUnknown"
                : "station.refusal.noSession";
            const reason =
              this.#inventory?.hosts.find((host) => host.reason)?.reason ?? "unknown";
            this.#emit({ type: "notice", key });
            this.#stdout.write(`[h2a] ${this.#t(key, { reason: singleLine(reason) })}\r\n`);
            this.#exitCode = 1;
            return 1;
          }
          this.#noticeOtherControllers();
        }

        const { snapshot, candidates } = resolveInitialContext();

        await this.#reacquireAllGuards();
        // S2 & ARCH.md §1 L1.2 & L3.3: only open, hydrated, non-cached portfolios
        // enqueue initial launches lazily — and when `restore [group]` was passed,
        // restrict the launch queue strictly to the requested group!
        const scopedKeys = this.#resolveScopedGroupKeys(snapshot?.workspaces ?? []);
        if (snapshot?.cached !== true && !this.#consultationMode) {
          // L5: the initial queue is the global startup order (swarm first);
          // pin-less snapshots keep the legacy restorable queue untouched.
          if (snapshot && this.#snapshotHasL5Pins(snapshot)) {
            this.#queueL5Pins(snapshot.workspaces, scopedKeys);
          } else {
            for (const workspace of snapshot?.workspaces ?? []) {
              if (
                workspace.open === false ||
                workspace.loaded === false ||
                workspace.cached === true
              ) {
                continue;
              }
              const wKey = workspaceKeyOf(workspace);
              if (scopedKeys !== undefined && !scopedKeys.has(wKey)) continue;
              this.#startRelaunchFile(workspace.restorable ?? [], wKey, workspace.title);
            }
          }
        }
        let shown = false;
        this.#quietRefusals = true;
        try {
          for (const candidate of candidates) {
            if (this.#ended || this.#humanActivatedLine || this.#request !== undefined) break;
            if ((await this.#switchTo(candidate, { initial: true })) === "displayed") {
              shown = true;
              break;
            }
          }
        } finally {
          this.#quietRefusals = false;
        }
        if (!shown && !this.#ended && this.#request === undefined) {
          // Nothing could be displayed (every session is held elsewhere, as when
          // restore tabs are still open): the panel lists them all and takes the
          // keyboard, so a session can be chosen — and taken only on confirmation.
          this.#stdout.write(
            `[h2a] ${this.#t("station.card.selectAnother")}\r\n${H2A_OUTER_MOUSE_ENABLE}`,
          );
          this.#panel.setOpen(true, { focus: true });
          this.#panel.paint();
          this.#openGateAtStartup();
        } else if (!this.#ended) {
          this.#openGateAtStartup();
        }
        // L5: bounded legacy-tmux probe AFTER the first paint (fire-and-forget,
        // never on the critical path, never blocking input or detach).
        void this.#probeLegacyTmuxOnce();
      }

      while (!this.#ended) {
        const request = this.#request;
        if (request !== undefined) {
          this.#request = undefined;
          // The slot is free: re-offer deferred pendings now, not at the next
          // snapshot — a switch held below suspends loop-driven refresh, so
          // a newer automatic epoch must begin here to supersede this one.
          void this.#maybePendingDisplay();
          await this.#switchTo(request.sessionId, { takeover: request.takeover, epoch: request.epoch });
          continue;
        }
        const lost = this.#view;
        if (lost !== undefined && lost.terminalEnded && this.#pendingLoss !== undefined) {
          await this.#settleLoss(lost);
        }
        const view = this.#liveView();
        let pauseMs = this.#idlePollMs;
        if (this.#transcript) {
          this.#flushPanelEscape();
          this.#refreshTranscript();
          void this.#refresher.maybeRefresh();
          pauseMs = IDLE_POLL_MAX_MS;
        } else if (view !== undefined) {
          if (view.active === undefined || view.transportFailure !== undefined) {
            const settled = await this.#reconnect(view);
            pauseMs = settled ? IDLE_POLL_MIN_MS : this.#reconnectDelayMs;
          } else if (this.#launch !== undefined && this.#launch.view === view) {
            // Subject 3: the card waits for the CLI to settle (5 s at most).
            await this.#launchTick(view);
            pauseMs = LAUNCH_POLL_MS;
          } else if (this.#history !== undefined && this.#history.view === view) {
            // The viewport is up: live output waits in the host until it closes.
            this.#flushPanelEscape();
            pauseMs = IDLE_POLL_MAX_MS;
          } else {
            const before = view.seq;
            await this.#follow(view);
            if (view.seq !== before) pauseMs = ACTIVE_POLL_MS;
          }
        } else {
          this.#flushPanelEscape();
          void this.#refresher.maybeRefresh();
          pauseMs = IDLE_POLL_MAX_MS;
        }
        this.#refreshOnConfigChange();
        if (this.#ended || this.#request !== undefined) continue;
        this.#tickRelaunchProgress();
        this.#emit({ type: "idle" });
        const historyEscapeAt = this.#history?.pendingEscapeAt;
        if (historyEscapeAt !== undefined) {
          pauseMs = Math.min(pauseMs, Math.max(0, historyEscapeAt + PANEL_ESCAPE_FLUSH_MS - this.#runtime.now()));
        }
        if (this.#echoRead) {
          // Also covers a key typed while the previous read was under way.
          this.#echoRead = false;
          pauseMs = Math.min(pauseMs, ECHO_POLL_MS);
        }
        await this.#pause(pauseMs);
      }
    } finally {
      // ARCH.md §1 L3.4: single global <= 500 ms shutdown budget (450 ms internal
      // target with safety margin) covering TTY restore, input drain, active lease
      // release, and transport close — WITHOUT killing any native PTY sessions.
      const shutdownDeadline = Date.now() + 450;
      const remainingShutdownMs = (): number => Math.max(0, shutdownDeadline - Date.now());
      const reason = this.#ended ?? "terminate";
      this.#closing = true;
      try {
        restoreStationTty((viewReset) => {
          // inc5-5 (gap 2): give the shell a clean screen. The panel, the
          // status bar and the session image are erased (the scrollback is
          // kept); the notice goes on the first row, the prompt right below.
          this.#stdout.write(`${STATION_CLOSE_CLEAR}[h2a] ${this.#t("station.notice.closed")}\r\n`);
          // A view resetting its modes already published the empty receipt.
          if (!viewReset) this.#runtime.saveTerminalReset?.("");
        }, Math.min(120, Math.max(20, remainingShutdownMs())));
      } finally {
        this.#runtime.offTerminate?.(terminate);
        this.#runtime.offResize(resize);
        uninstallSuspend?.();
        stdin.removeListener("data", this.#onInput);
        stdin.removeListener("end", onEnd);
        stdin.pause();
        const view = this.#view;
        this.#refresher.dispose();
        this.#backgroundReads.abort();
        this.#transcript?.dispose();
        this.#panel.dispose();
        if (view) {
          view.detached = true;
          const budgetMs = remainingShutdownMs();
          if (budgetMs > 0) {
            await Promise.race([
              (async () => {
                await view.drainInputPump().catch(() => {});
                if (remainingShutdownMs() > 0) {
                  await view.releaseActive().catch(() => {});
                }
              })(),
              new Promise<void>((resolve) => {
                const t = setTimeout(resolve, budgetMs);
                t.unref?.();
              }),
            ]);
          }
          view.dispose();
        }
        // The guards are persisted: a relaunch takes them again on old hosts.
        // Closing transport links never kills child PTY sessions.
        for (const socketPath of [...this.#links.keys()]) this.#dropLink(socketPath);
        for (const client of [...this.#inventoryClients]) {
          try {
            client.close();
          } catch {
            /* already closed */
          }
        }
        this.#snapshotCache.close();
        this.#emit({ type: "closed", reason });
      }
    }
    return this.#exitCode;
  }
}

/**
 * Run the station on this terminal until the detach byte, the end of stdin or
 * a termination signal. Returns 0 on a normal close, 1 when nothing could be
 * opened (no live session, or an unknown host view).
 */
export function runStation(
  runtime: StationRuntime,
  options: StationOptions,
): Promise<number> {
  return new Station(runtime, options).run();
}

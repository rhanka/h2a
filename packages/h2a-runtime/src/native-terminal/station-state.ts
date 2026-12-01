/**
 * Persistent state of the station (S1, r4 §2).
 *
 * The file keeps only what the station cannot read back from a host: the
 * active tab, the last displayed session of each tab, the panel width chosen
 * by hand, and the local compatibility guards held on hosts that predate the
 * composer broker. The
 * manual pin, the drafts and every lease live in the host, never here.
 *
 * Reads are tolerant (absent or unreadable ⇒ empty state, never a launch
 * failure). Writes are atomic, owner-only, last writer wins.
 */
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export const STATION_STATE_VERSION = 1 as const;
export const STATION_STATE_FILE_NAME = "station-state.json";
const STATION_STATE_MAX_BYTES = 1024 * 1024;
/** Accepted range of a remembered panel width, in columns. */
const STATION_PANEL_WIDTH_MIN = 20;
const STATION_PANEL_WIDTH_MAX = 120;
/** Accepted range of the remembered Décisions/Suivi share of the panel height, in percent. */
export const STATION_BOTTOM_PERCENT_MIN = 20;
export const STATION_BOTTOM_PERCENT_MAX = 50;

function validBottomPercent(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= STATION_BOTTOM_PERCENT_MIN &&
    value <= STATION_BOTTOM_PERCENT_MAX
  );
}

/** Identity of the lease a local compatibility guard was taken under. */
export type StationCompatGuard = Readonly<{
  generation: string;
  incarnation: string;
}>;

export type StationState = Readonly<{
  activeTab?: string;
  /** Panel width chosen by hand; absent ⇒ the station sizes the panel itself. */
  panelWidth?: number;
  /** Share of the panel height given to the Décisions/Suivi zone, chosen by hand. */
  bottomPercent?: number;
  lastSessionByTab: Readonly<Record<string, string>>;
  compatGuards: Readonly<Record<string, StationCompatGuard>>;
}>;

export const EMPTY_STATION_STATE: StationState = Object.freeze({
  lastSessionByTab: Object.freeze({}),
  compatGuards: Object.freeze({}),
});

export type StationStateRead = Readonly<{
  state: StationState;
  status: "ok" | "absent" | "unreadable";
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function normalize(raw: unknown): StationState | undefined {
  if (!isRecord(raw) || raw.version !== STATION_STATE_VERSION) return undefined;
  const lastSessionByTab: Record<string, string> = {};
  if (isRecord(raw.lastSessionByTab)) {
    for (const [tab, session] of Object.entries(raw.lastSessionByTab)) {
      if (tab.length > 0 && nonEmptyString(session)) lastSessionByTab[tab] = session;
    }
  }
  const compatGuards: Record<string, StationCompatGuard> = {};
  if (isRecord(raw.compatGuards)) {
    for (const [session, guard] of Object.entries(raw.compatGuards)) {
      if (
        session.length > 0 &&
        isRecord(guard) &&
        nonEmptyString(guard.generation) &&
        nonEmptyString(guard.incarnation)
      ) {
        compatGuards[session] = {
          generation: guard.generation,
          incarnation: guard.incarnation,
        };
      }
    }
  }
  const panelWidth =
    typeof raw.panelWidth === "number" &&
    Number.isInteger(raw.panelWidth) &&
    raw.panelWidth >= STATION_PANEL_WIDTH_MIN &&
    raw.panelWidth <= STATION_PANEL_WIDTH_MAX
      ? raw.panelWidth
      : undefined;
  return {
    ...(nonEmptyString(raw.activeTab) ? { activeTab: raw.activeTab } : {}),
    ...(panelWidth !== undefined ? { panelWidth } : {}),
    ...(validBottomPercent(raw.bottomPercent) ? { bottomPercent: raw.bottomPercent } : {}),
    lastSessionByTab,
    compatGuards,
  };
}

/** Tolerant read: never throws, never follows a symlinked state file. */
export function readStationState(path: string): StationStateRead {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return {
      state: EMPTY_STATION_STATE,
      status: code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unreadable",
    };
  }
  if (!stat.isFile() || stat.size > STATION_STATE_MAX_BYTES) {
    return { state: EMPTY_STATION_STATE, status: "unreadable" };
  }
  try {
    const state = normalize(JSON.parse(readFileSync(path, "utf8")));
    if (state === undefined) return { state: EMPTY_STATION_STATE, status: "unreadable" };
    return { state, status: "ok" };
  } catch {
    return { state: EMPTY_STATION_STATE, status: "unreadable" };
  }
}

/**
 * Atomic owner-only write (process-private temporary file, then rename). A
 * write failure is swallowed: losing the remembered tab must never end the
 * station. Returns whether the state reached the disk.
 */
export function writeStationState(path: string, state: StationState): boolean {
  const payload = JSON.stringify(
    {
      version: STATION_STATE_VERSION,
      ...(state.activeTab !== undefined ? { activeTab: state.activeTab } : {}),
      ...(state.panelWidth !== undefined ? { panelWidth: state.panelWidth } : {}),
      ...(state.bottomPercent !== undefined ? { bottomPercent: state.bottomPercent } : {}),
      lastSessionByTab: state.lastSessionByTab,
      compatGuards: Object.fromEntries(
        Object.entries(state.compatGuards).map(([session, guard]) => [
          session,
          { generation: guard.generation, incarnation: guard.incarnation },
        ]),
      ),
    },
    null,
    2,
  );
  const tmp = `${path}.tmp.${process.pid}`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rmSync(tmp, { force: true });
    // `wx` never follows a symlink planted at the temporary name.
    writeFileSync(tmp, payload, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    return true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    return false;
  }
}

/** Record the session displayed in a tab (canonical group key); that tab becomes active. */
export function withDisplayedSession(
  state: StationState,
  tabKey: string,
  sessionId: string,
): StationState {
  return {
    ...state,
    activeTab: tabKey,
    lastSessionByTab: { ...state.lastSessionByTab, [tabKey]: sessionId },
  };
}

export function withActiveTab(state: StationState, tabKey: string): StationState {
  return { ...state, activeTab: tabKey };
}

/**
 * Look up the remembered session for a workspace using its canonical `groupKey`
 * (`id:<ULID>`, `title:<Title>`, or `view:other`), falling back to a legacy
 * bare-title entry written before canonical group keys (`ARCH.md §1 L1.1`).
 */
export function rememberedSessionForGroup(
  state: StationState,
  groupKey: string,
  legacyTitle?: string,
): string | undefined {
  const exact = state.lastSessionByTab[groupKey];
  if (exact !== undefined) return exact;
  if (legacyTitle !== undefined) {
    return state.lastSessionByTab[legacyTitle];
  }
  return undefined;
}

/**
 * Return true when `rememberedTab` (`state.activeTab`) identifies this workspace,
 * matching canonical `groupKey` first and legacy bare `title` for migration.
 */
export function matchesRememberedGroup(
  rememberedTab: string | undefined,
  groupKey: string,
  legacyTitle?: string,
): boolean {
  if (rememberedTab === undefined) return false;
  if (rememberedTab === groupKey) return true;
  if (legacyTitle !== undefined && rememberedTab === legacyTitle) return true;
  return false;
}

/** Remember the panel width chosen by hand (out-of-range values are ignored). */
export function withPanelWidth(state: StationState, width: number): StationState {
  if (
    !Number.isInteger(width) ||
    width < STATION_PANEL_WIDTH_MIN ||
    width > STATION_PANEL_WIDTH_MAX
  ) {
    return state;
  }
  return { ...state, panelWidth: width };
}

/** Remember the Décisions/Suivi share chosen by hand (out-of-range values are ignored). */
export function withBottomPercent(state: StationState, percent: number): StationState {
  if (!validBottomPercent(percent)) return state;
  return { ...state, bottomPercent: percent };
}

export function withCompatGuard(
  state: StationState,
  sessionId: string,
  guard: StationCompatGuard,
): StationState {
  return {
    ...state,
    compatGuards: {
      ...state.compatGuards,
      [sessionId]: { generation: guard.generation, incarnation: guard.incarnation },
    },
  };
}

export function withoutCompatGuard(
  state: StationState,
  sessionId: string,
): StationState {
  if (!(sessionId in state.compatGuards)) return state;
  const { [sessionId]: _dropped, ...rest } = state.compatGuards;
  return { ...state, compatGuards: rest };
}

/**
 * Live read-only snapshot projection for the native right panel (L0.5a,
 * PANEL §4.2, §4.3, §4.5, §11; r4 §5 OQ-19(b)).
 *
 * Rules:
 * - Zero `restore()` calls (never writes or launches), zero `spawnSync` calls.
 * - Reads native host inventory in-process via `collectNativeInventory` /
 *   `resolveNativeOwner` (`nt/fleet.ts`) and reuses pure restore helpers
 *   (`registrySessions`, `reconcileRunConvIds`, `managedLiveLookupFromSnapshot`).
 * - Resolves the sibling `track` binary asynchronously via `execFile` (no shell,
 *   separate args, 5 s timeout) and caches results per `(events.jsonl size, mtimeNs)`,
 *   coalescing concurrent reads and publishing only still-current revisions.
 * - No `@sentropic/track` or `@sentropic/h2a` package import: works in isolated
 *   `@sentropic/h2a-runtime` installs even when `track` is absent (degrading only
 *   the Track source).
 */

import { execFile as execFileCb } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  isLayoutGroupOpen,
  isUnsupportedLayoutGroupVersion,
  isValidUlid,
  layoutGroupKey,
  normalizeLayoutConfig,
  readRemoteConfig,
  resolveConfigPath,
  sortLayoutGroups,
  SYNTHETIC_OTHER_GROUP_KEY,
  type LayoutConfig,
  type LayoutGroup,
  type RemoteCliConfig,
} from "../config.js";
import { readPaneReceipts } from "../portfolio-pin-writer.js";
import type { HostViewSnapshot } from "../launch-layout.js";
import { readBootId, readBootTimeMs, recordedUnderAnotherBoot } from "../proc-identity.js";
import {
  isConversationStoppedByOwner,
  isEntryStoppedByOwner,
  isExactConversationId,
  isManagedLocalKind,
  loadRegistry,
  ownerStoppedRestartIdentity,
  resolveRegistryPath,
  type RawRow,
  type RegistryEntry,
} from "../registry.js";
import {
  discoverSessions,
  discoverSessionsAsync,
  discoverSessionsForProjectsAsync,
  isRestorableDiscoveredSession,
  managedLiveLookupFromSnapshot,
  readConversationCustomTitle,
  reconcileRunConvIds,
  registrySessions,
  type DiscoveredSession,
  type LegacySessionEvidence,
} from "../restore.js";
import {
  buildRestorePlan,
  decideLayoutTab,
  planLayoutLaunch,
  projectForCwd,
  resumeArgvVerified,
  tabRunInvocation,
  type LayoutTab,
  type RestorePlanResult,
  type TabLaunchDecision,
} from "../restore-plan.js";
import {
  readMcpAttestationsFromStore,
} from "../status-projection.js";
import {
  localSessionName,
  slugify,
} from "../tmux.js";
import {
  projectChildrenForConductor,
  readSubagentRegistryProjection,
  resolvePanelH2aRoot,
  type SubagentProjectorOptions,
  type SubagentRegistryProjector,
} from "./subagent-projection.js";
import {
  collectActiveWriters,
  defaultListClaudeSessions,
  defaultListTmuxPanes,
  type ActiveWriterProbes,
  type ExternalActiveWriter,
  type TmuxPaneProbeResult,
} from "./active-writers.js";
import { NativeTerminalClient } from "./client.js";
import {
  cliQuestionLabel,
  type CliQuestionHostReader,
  type CliQuestionSessionInput,
  type CliQuestionWatcher,
} from "@sentropic/cluster-mesh/workstation/terminal";
import { loadHeadlessTerminal } from "./headless-terminal.js";
import {
  collectNativeInventory,
  resolveNativeOwner,
  type NativeInventory,
  type NativeInventoryClient,
} from "./fleet.js";
import { NATIVE_TERMINAL_PROTOCOL_VERSION } from "./protocol.js";
import {
  scanUnmanagedLiveSessions,
  sharedUnmanagedScanCache,
  type UnmanagedSessionProbe,
} from "./unmanaged-sessions.js";
import { claudeSubagentEvidence, claudeSubagentMeta, type ClaudeSubagentEvidence, type TranscriptEnvironment, type TranscriptTarget } from "./unmanaged-transcript.js";
import { foldAndAge, foldCounterLabel, paneLaneIdentifier, subagentDisplayName, subagentLifecycle } from "../pane-core/sessions.js";
import {
  buildRightPanelSnapshot,
  classifyDossierRef,
  decisionSeenKey,
  decisionsFromTrackDecisions,
  formatWorkspaceRepoName,
  normalizeDisplayProfile,
  normalizeDisplayRole,
  resolveDecisionBlockingState,
  type RightPanelDecision,
  type RightPanelDelegatedChild,
  type RightPanelDossierLinkClass,
  type RightPanelDraftCapabilityState,
  type RightPanelDraftRecoveryState,
  type RightPanelOwnerRestartDescriptor,
  type RightPanelPinnedRow,
  type RightPanelProjectDecisionsDegraded,
  type RightPanelRestorableRow,
  type RightPanelSession,
  type RightPanelSessionStatus,
  type RightPanelSnapshot,
  type RightPanelSnapshotPartition,
  type RightPanelTrackItem,
  type RightPanelWorkspace,
  type RightPanelConductorSeat,
  type RightPanelWorkspaceHydrationState,
  type TrackDecisionRow,
} from "./right-panel.js";
import { conductorSeatCache, type ConductorSeatReader } from "./right-panel-conductor-seats.js";
import {
  inspectPrivateNativeTerminalSocket,
  knownNativeTerminalSocketPaths,
  sameNativeTerminalSocket,
} from "./socket-path.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SIBLING_CLI_TIMEOUT_MS = 5_000;
const BOUNDED_READ_MAX_BYTES = 64 * 1024;
const DEFAULT_PRESENCE_EXPIRY_MS = 90_000;
const INSTANCE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,255}$/;
const ITEM_LINK_KINDS = new Set(["artifact", "spec", "decision"]);

export type SiblingBinaryTarget = Readonly<{
  command: string;
  prefixArgs: readonly string[];
}>;

export type SiblingExecResult =
  | { readonly ok: true; readonly stdout: string; readonly stderr: string }
  | {
      readonly ok: false;
      readonly reason: "enoent" | "timeout" | "nonzero" | "invalid-json" | "error";
      readonly exitCode?: number | null;
      readonly message: string;
    };

export type SiblingExecFn = (
  command: string,
  args: readonly string[],
  options: {
    readonly timeoutMs: number;
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
  },
) => Promise<SiblingExecResult>;

/**
 * Resolve the sibling `track` executable without shell expansion or package
 * dependency. Reusable by lots 16–20 (`02-L0.5a` Step 4).
 */
export function resolveTrackBinaryTarget(
  env: NodeJS.ProcessEnv = process.env,
): SiblingBinaryTarget {
  const entry = env.H2A_TRACK_ENTRY?.trim();
  if (entry) {
    return { command: process.execPath, prefixArgs: [entry] };
  }
  const explicitBin = env.H2A_TRACK_BIN?.trim();
  if (explicitBin) {
    return { command: explicitBin, prefixArgs: [] };
  }
  if (env.H2A_TRACK_DISABLE_SIBLING !== "1") {
    const candidates = [
      resolve(HERE, "../../../track/dist/cli/bin.js"),
      resolve(HERE, "../../../../track/dist/cli/bin.js"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return { command: process.execPath, prefixArgs: [candidate] };
      }
    }
  }
  return { command: "track", prefixArgs: [] };
}

/** Async `execFile` runner (no shell, separate args, 5 s timeout). */
export function defaultSiblingExec(
  command: string,
  args: readonly string[],
  options: {
    readonly timeoutMs: number;
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
  },
): Promise<SiblingExecResult> {
  return new Promise((resolveResult) => {
    execFileCb(
      command,
      [...args],
      {
        timeout: options.timeoutMs,
        cwd: options.cwd,
        env: options.env,
        signal: options.signal,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolveResult({
            ok: true,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
          return;
        }
        const err = error as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string | null;
          code?: string | number;
        };
        if (err.code === "ENOENT") {
          resolveResult({
            ok: false,
            reason: "enoent",
            message: err.message,
          });
          return;
        }
        if (err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT") {
          resolveResult({
            ok: false,
            reason: "timeout",
            message: err.message,
          });
          return;
        }
        if (typeof err.code === "number") {
          resolveResult({
            ok: false,
            reason: "nonzero",
            exitCode: err.code,
            message: String(stderr || err.message),
          });
          return;
        }
        resolveResult({
          ok: false,
          reason: "error",
          message: err.message,
        });
      },
    );
  });
}

/**
 * Resolve a project's Track journal of record (`PANEL §4.3`):
 * 1. Explicit `rightPanel.trackDirs[project]` override.
 * 2. Repository main checkout (resolving linked worktree `.git` file via
 *    `gitdir` + `commondir` so a stale worktree `.track` is never treated as
 *    authoritative).
 */
function journalBoundaryFor(cwd: string, srcRoot?: string, home?: string): string | undefined {
  const abs = resolve(cwd);
  if (srcRoot) {
    const absSrc = resolve(srcRoot);
    if (abs === absSrc || abs.startsWith(`${absSrc}/`) || abs.startsWith(`${absSrc}\\`)) {
      return absSrc;
    }
  }
  if (home) {
    const absHome = resolve(home);
    if (abs === absHome || abs.startsWith(`${absHome}/`) || abs.startsWith(`${absHome}\\`)) {
      return absHome;
    }
  }
  return undefined;
}

export function resolveJournalOfRecord(
  project: string,
  projectCwd: string,
  trackDirs?: Readonly<Record<string, string>>,
  stopAboveDir?: string,
): { readonly trackDir: string; readonly repoRoot: string; readonly eventsPath: string } {
  const configured = trackDirs?.[project]?.trim();
  if (configured) {
    const abs = isAbsolute(configured) ? configured : resolve(projectCwd, configured);
    return {
      trackDir: abs,
      repoRoot: dirname(abs),
      eventsPath: join(abs, "events.jsonl"),
    };
  }

  let cursor = resolve(projectCwd);
  const fallbackTrack = join(cursor, ".track");
  if (!existsSync(cursor)) {
    return {
      trackDir: fallbackTrack,
      repoRoot: cursor,
      eventsPath: join(fallbackTrack, "events.jsonl"),
    };
  }
  const stopBoundary = stopAboveDir ? resolve(stopAboveDir) : undefined;
  for (;;) {
    if (stopBoundary !== undefined && cursor === stopBoundary) break;
    const dotGit = join(cursor, ".git");
    try {
      const st = statSync(dotGit);
      if (st.isDirectory()) {
        const trackDir = join(cursor, ".track");
        return {
          trackDir,
          repoRoot: cursor,
          eventsPath: join(trackDir, "events.jsonl"),
        };
      }
      if (st.isFile()) {
        const raw = readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(raw);
        if (match && match[1]) {
          const gitDir = resolve(cursor, match[1].trim());
          let commonDir = resolve(gitDir, "../..");
          try {
            const commonRaw = readFileSync(join(gitDir, "commondir"), "utf8").trim();
            if (commonRaw) commonDir = resolve(gitDir, commonRaw);
          } catch {
            // Fall back to standard `<main>/.git/worktrees/<name>` parent.
          }
          const mainRoot = dirname(commonDir);
          const trackDir = join(mainRoot, ".track");
          return {
            trackDir,
            repoRoot: mainRoot,
            eventsPath: join(trackDir, "events.jsonl"),
          };
        }
      }
    } catch {
      // Keep walking up.
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  return {
    trackDir: fallbackTrack,
    repoRoot: resolve(projectCwd),
    eventsPath: join(fallbackTrack, "events.jsonl"),
  };
}

function statEventsRevision(trackDir: string): string | undefined {
  try {
    const st = statSync(join(trackDir, "events.jsonl"), { bigint: true });
    if (!st.isFile()) return undefined;
    return `${st.size}:${st.mtimeNs}`;
  } catch {
    return undefined;
  }
}

export type TrackCachedJsonResult<T> =
  | { readonly ok: true; readonly data: T; readonly revision: string }
  | {
      readonly ok: false;
      readonly reason:
        | "missing-journal"
        | "enoent"
        | "timeout"
        | "nonzero"
        | "invalid-json"
        | "error";
      readonly message: string;
    };

export type TrackProjectSource = Readonly<{
  project: string;
  trackDir: string;
  repoRoot: string;
  workspace?: string;
}>;

export type TrackDecisionWithAttribution = Readonly<{
  decision: RightPanelDecision;
  /** Candidate actor ids from decision `accountable` and DECIDES target items' RACI. */
  actorIds: readonly string[];
  workspace?: string;
}>;

export type TrackJournalDecisionsResult = Readonly<{
  decisions: readonly RightPanelDecision[];
  attributions: readonly TrackDecisionWithAttribution[];
  degraded: boolean;
  reason?: string;
  revision?: string;
}>;

export type TrackJournalItemsResult = Readonly<{
  items: readonly RightPanelTrackItem[];
  degraded: boolean;
  reason?: string;
  revision?: string;
}>;

type GraphExportShape = {
  nodes?: readonly {
    id?: string;
    node_type?: string;
    blocker_kind?: string;
    open?: boolean;
    ref?: string;
    target_id?: string;
  }[];
  edges?: readonly {
    source?: string;
    from?: string;
    target?: string;
    to?: string;
    relation?: string;
    relation_type?: string;
    blocker_kind?: string;
    open?: boolean;
  }[];
};

type TrackItemListRowShape = {
  id?: unknown;
  title?: unknown;
  kind?: unknown;
  bucket?: unknown;
  status?: unknown;
  stage?: unknown;
  realization?: unknown;
  acceptance?: unknown;
  workspace?: unknown;
  accountable?: unknown;
  responsible?: unknown;
  wpLabel?: unknown;
};

type ItemShowShape = {
  id?: string;
  accountable?: string;
  responsible?: readonly string[];
  links?: readonly { kind?: string; locator?: string }[];
};

type FocusJsonShape = {
  nodes?: readonly { kind?: string; state?: string }[];
};

/**
 * Revision-keyed async cache over the sibling `track` binary (`02-L0.5a` Step 4,
 * reusable by lots 16–20).
 *
 * - First read populates the cache; subsequent reads at the same `(size, mtimeNs)`
 *   of `events.jsonl` launch ZERO subprocesses.
 * - Concurrent requests for the same `(trackDir, args, revision)` share one
 *   in-flight Promise.
 * - Stale completions (where `events.jsonl` changed while the subprocess ran)
 *   never overwrite the cache.
 */
export class TrackJournalCache {
  readonly #target: SiblingBinaryTarget;
  readonly #exec: SiblingExecFn;
  readonly #timeoutMs: number;
  readonly #env: NodeJS.ProcessEnv | undefined;
  readonly #signal: AbortSignal | undefined;

  readonly #jsonCache = new Map<string, { revision: string; data: unknown }>();
  readonly #jsonInFlight = new Map<string, Promise<TrackCachedJsonResult<unknown>>>();

  readonly #decisionsCache = new Map<
    string,
    { revision: string; result: TrackJournalDecisionsResult }
  >();
  readonly #decisionsInFlight = new Map<string, Promise<TrackJournalDecisionsResult>>();
  readonly #itemsCache = new Map<
    string,
    { revision: string; result: TrackJournalItemsResult }
  >();
  readonly #itemsInFlight = new Map<string, Promise<TrackJournalItemsResult>>();

  constructor(opts?: {
    target?: SiblingBinaryTarget;
    exec?: SiblingExecFn;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }) {
    this.#env = opts?.env;
    this.#signal = opts?.signal;
    this.#target = opts?.target ?? resolveTrackBinaryTarget(opts?.env ?? process.env);
    this.#exec = opts?.exec ?? defaultSiblingExec;
    this.#timeoutMs = opts?.timeoutMs ?? SIBLING_CLI_TIMEOUT_MS;
  }

  clear(): void {
    this.#jsonCache.clear();
    this.#jsonInFlight.clear();
    this.#decisionsCache.clear();
    this.#decisionsInFlight.clear();
    this.#itemsCache.clear();
    this.#itemsInFlight.clear();
  }

  async runCachedJson<T>(params: {
    readonly trackDir: string;
    readonly args: readonly string[];
    readonly cwd?: string;
  }): Promise<TrackCachedJsonResult<T>> {
    if (this.#signal?.aborted) return { ok: false, reason: "error", message: "Track read cancelled" };
    const revision = statEventsRevision(params.trackDir);
    if (revision === undefined) {
      return {
        ok: false,
        reason: "missing-journal",
        message: `missing events.jsonl in ${params.trackDir}`,
      };
    }

    const cacheKey = `${params.trackDir}\u0000${params.args.join("\u0000")}`;
    const cached = this.#jsonCache.get(cacheKey);
    if (cached && cached.revision === revision) {
      return { ok: true, data: cached.data as T, revision };
    }

    const flightKey = `${cacheKey}\u0000${revision}`;
    const existing = this.#jsonInFlight.get(flightKey);
    if (existing) {
      return (await existing) as TrackCachedJsonResult<T>;
    }

    const work = (async (): Promise<TrackCachedJsonResult<unknown>> => {
      const fullArgs = [
        ...this.#target.prefixArgs,
        ...params.args,
        "--track-dir",
        params.trackDir,
      ];
      const execRes = await this.#exec(this.#target.command, fullArgs, {
        timeoutMs: this.#timeoutMs,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(this.#env ? { env: this.#env } : {}),
        ...(this.#signal ? { signal: this.#signal } : {}),
      });
      if (!execRes.ok) {
        return {
          ok: false,
          reason: execRes.reason,
          message: execRes.message,
        };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(execRes.stdout);
      } catch (err) {
        return {
          ok: false,
          reason: "invalid-json",
          message: `invalid JSON from track: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      // Publish to cache ONLY if the revision is still current.
      if (statEventsRevision(params.trackDir) === revision) {
        this.#jsonCache.set(cacheKey, { revision, data: parsed });
      }
      return { ok: true, data: parsed, revision };
    })().finally(() => {
      this.#jsonInFlight.delete(flightKey);
    });

    this.#jsonInFlight.set(flightKey, work);
    return (await work) as TrackCachedJsonResult<T>;
  }

  async readDecisions(source: TrackProjectSource): Promise<TrackJournalDecisionsResult> {
    const revision = statEventsRevision(source.trackDir);
    if (revision === undefined) {
      return {
        decisions: [],
        attributions: [],
        degraded: true,
        reason: "missing-journal",
      };
    }

    const cacheKey = `${source.trackDir}\u0000${source.workspace ?? "*"}`;
    const cached = this.#decisionsCache.get(cacheKey);
    if (cached && cached.revision === revision) {
      return cached.result;
    }

    const flightKey = `${cacheKey}\u0000${revision}`;
    const existing = this.#decisionsInFlight.get(flightKey);
    if (existing) return existing;

    const work = this.#loadDecisionsForRevision(source, revision, cacheKey).finally(() => {
      this.#decisionsInFlight.delete(flightKey);
    });
    this.#decisionsInFlight.set(flightKey, work);
    return work;
  }

  async #loadDecisionsForRevision(
    source: TrackProjectSource,
    revision: string,
    cacheKey: string,
  ): Promise<TrackJournalDecisionsResult> {
    const lsArgs = [
      "decision",
      "ls",
      ...(source.workspace ? ["--workspace", source.workspace] : []),
      "--format",
      "json",
    ];
    const lsRes = await this.runCachedJson<unknown>({
      trackDir: source.trackDir,
      args: lsArgs,
      cwd: source.repoRoot,
    });
    if (!lsRes.ok || !Array.isArray(lsRes.data)) {
      return {
        decisions: [],
        attributions: [],
        degraded: true,
        reason: lsRes.ok ? "invalid-json" : lsRes.reason,
      };
    }

    const rawRows = (lsRes.data as TrackDecisionRow[]).filter(
      (r) => r && typeof r.id === "string" && (r.outcome === "pending" || r.outcome === "deferred"),
    );
    const baseDecisions = decisionsFromTrackDecisions(rawRows, {
      repoRoot: source.repoRoot,
    });

    // Determine which decisions need DECIDES -> item show enrichment (missing link or missing accountable),
    // blocking qualification via open Blocker nodes/edges, or focus enrichment (missing openQuestionCount).
    const rawById = new Map(rawRows.map((r) => [r.id, r]));
    const needsItemEnrichment = baseDecisions.filter((d) => {
      const raw = rawById.get(d.id);
      return !d.dossierLink || !raw?.accountable;
    });
    const needsBlockingGraph = baseDecisions.some(
      (d) => resolveDecisionBlockingState(d) === undefined,
    );

    const decidesTargets = new Map<string, string[]>();
    const openBlockingDecisionIds = new Set<string>();
    let blockerGraphKnown = false;
    if (needsItemEnrichment.length > 0 || needsBlockingGraph) {
      const graphRes = await this.runCachedJson<GraphExportShape>({
        trackDir: source.trackDir,
        args: ["export-graph"],
        cwd: source.repoRoot,
      });
      if (
        graphRes.ok &&
        graphRes.data &&
        typeof graphRes.data === "object" &&
        !Array.isArray(graphRes.data) &&
        (Array.isArray(graphRes.data.nodes) || Array.isArray(graphRes.data.edges))
      ) {
        blockerGraphKnown = true;
        for (const node of graphRes.data.nodes ?? []) {
          if (
            node &&
            node.node_type === "Blocker" &&
            node.blocker_kind === "decision" &&
            node.open === true &&
            typeof node.ref === "string" &&
            node.ref.length > 0
          ) {
            openBlockingDecisionIds.add(node.ref);
          }
        }
        for (const edge of graphRes.data.edges ?? []) {
          const rel = edge.relation ?? edge.relation_type;
          const from = edge.from ?? edge.source;
          const to = edge.to ?? edge.target;
          if (rel === "BLOCKS" && edge.blocker_kind === "decision" && edge.open === true && from) {
            openBlockingDecisionIds.add(from);
          }
          if (rel !== "DECIDES" || !from || !to) continue;
          const list = decidesTargets.get(from) ?? [];
          if (!list.includes(to)) list.push(to);
          decidesTargets.set(from, list);
        }
      }
    }

    const itemCache = new Map<string, ItemShowShape | null>();
    const loadItem = async (itemId: string): Promise<ItemShowShape | null> => {
      if (itemCache.has(itemId)) return itemCache.get(itemId)!;
      const itemRes = await this.runCachedJson<ItemShowShape | null>({
        trackDir: source.trackDir,
        args: ["item", "show", itemId],
        cwd: source.repoRoot,
      });
      const val = itemRes.ok && itemRes.data && typeof itemRes.data === "object" ? itemRes.data : null;
      itemCache.set(itemId, val);
      return val;
    };

    const enrichedDecisions: RightPanelDecision[] = [];
    const attributions: TrackDecisionWithAttribution[] = [];

    for (const base of baseDecisions) {
      const raw = rawById.get(base.id);
      let dossierLink = base.dossierLink;
      let dossierLinkClass: RightPanelDossierLinkClass | undefined = base.dossierLinkClass;
      let kind = base.kind;
      const actorIds: string[] = [];
      if (raw?.accountable) actorIds.push(raw.accountable);

      const targetIds = decidesTargets.get(base.id) ?? [];
      for (const targetId of targetIds) {
        const item = await loadItem(targetId);
        if (!item) continue;
        if (typeof item.accountable === "string" && item.accountable) {
          actorIds.push(item.accountable);
        }
        if (Array.isArray(item.responsible)) {
          for (const resp of item.responsible) {
            if (typeof resp === "string" && resp) actorIds.push(resp);
          }
        }
        // Priority 2 (`PANEL §4.3`): target item links[] with kind in {artifact, spec, decision}.
        if (!dossierLink && Array.isArray(item.links)) {
          for (const link of item.links) {
            if (
              typeof link.kind === "string" &&
              ITEM_LINK_KINDS.has(link.kind) &&
              typeof link.locator === "string" &&
              link.locator.trim().length > 0
            ) {
              const classified = classifyDossierRef(link.locator, source.repoRoot);
              dossierLink = classified.link;
              dossierLinkClass = classified.linkClass;
              break;
            }
          }
        }
      }

      // If `openQuestionCount` was absent from `decision ls`, consult `track focus --format json`.
      if (raw && raw.openQuestionCount === undefined && kind !== "question" && raw.workspace) {
        const focusRes = await this.runCachedJson<FocusJsonShape>({
          trackDir: source.trackDir,
          args: ["focus", base.id, "--workspace", raw.workspace, "--format", "json"],
          cwd: source.repoRoot,
        });
        if (
          focusRes.ok &&
          Array.isArray(focusRes.data?.nodes) &&
          focusRes.data.nodes.some((n) => n.kind === "question" && n.state === "open")
        ) {
          kind = "question";
        }
      }

      const actorList = [...new Set(actorIds)];
      const explicitBlocking = resolveDecisionBlockingState(base);
      const blockingState =
        explicitBlocking ??
        (blockerGraphKnown
          ? openBlockingDecisionIds.has(base.id)
            ? "blocking"
            : "awaited"
          : undefined);
      const finalDecision: RightPanelDecision = {
        ...base,
        kind,
        ...(blockingState !== undefined
          ? { blockingState, blocking: blockingState === "blocking" }
          : {}),
        ...(actorList.length > 0 ? { actorIds: actorList } : {}),
        project: source.project,
        journalOfRecord: source.trackDir,
        source: base.isOwnerGate ? "owner-gate" : "track",
        ...(dossierLink ? { dossierLink } : {}),
        ...(dossierLinkClass ? { dossierLinkClass } : {}),
        revisionKey: `${base.id}:${base.outcome ?? "pending"}:${blockingState ?? ""}:${base.title}:${dossierLink ?? ""}:${kind}`,
      };
      enrichedDecisions.push(finalDecision);
      attributions.push({
        decision: finalDecision,
        actorIds: actorList,
        ...(raw?.workspace ? { workspace: raw.workspace } : {}),
      });
    }

    const result: TrackJournalDecisionsResult = {
      decisions: enrichedDecisions,
      attributions,
      degraded: false,
      revision,
    };
    if (statEventsRevision(source.trackDir) === revision) {
      this.#decisionsCache.set(cacheKey, { revision, result });
    }
    return result;
  }

  async readTrackingItems(source: TrackProjectSource): Promise<TrackJournalItemsResult> {
    const revision = statEventsRevision(source.trackDir);
    if (revision === undefined) {
      return {
        items: [],
        degraded: true,
        reason: "missing-journal",
      };
    }

    const cacheKey = `${source.trackDir}\u0000${source.workspace ?? "*"}`;
    const cached = this.#itemsCache.get(cacheKey);
    if (cached && cached.revision === revision) {
      return cached.result;
    }

    const flightKey = `${cacheKey}\u0000${revision}`;
    const existing = this.#itemsInFlight.get(flightKey);
    if (existing) return existing;

    const work = (async (): Promise<TrackJournalItemsResult> => {
      const lsRes = await this.runCachedJson<unknown>({
        trackDir: source.trackDir,
        args: [
          "item",
          "ls",
          ...(source.workspace ? ["--workspace", source.workspace] : []),
          "--format",
          "json",
        ],
        cwd: source.repoRoot,
      });
      if (!lsRes.ok || !Array.isArray(lsRes.data)) {
        return {
          items: [],
          degraded: true,
          reason: lsRes.ok ? "invalid-json" : lsRes.reason,
        };
      }
      const items: RightPanelTrackItem[] = [];
      for (const raw of lsRes.data as TrackItemListRowShape[]) {
        if (!raw || typeof raw !== "object") continue;
        if (typeof raw.id !== "string" || raw.id.length === 0) continue;
        if (typeof raw.title !== "string" || raw.title.trim().length === 0) continue;
        const hasItemShape =
          typeof raw.realization === "string" ||
          typeof raw.bucket === "string" ||
          typeof raw.stage === "string";
        if (!hasItemShape) continue;

        const actorIds: string[] = [];
        if (typeof raw.accountable === "string" && raw.accountable.trim()) {
          actorIds.push(raw.accountable.trim());
        }
        if (Array.isArray(raw.responsible)) {
          for (const resp of raw.responsible) {
            if (typeof resp === "string" && resp.trim()) actorIds.push(resp.trim());
          }
        }
        const statusRaw =
          typeof raw.status === "string" && raw.status.trim()
            ? raw.status.trim()
            : typeof raw.realization === "string" && raw.realization.trim()
              ? raw.realization.trim()
              : typeof raw.bucket === "string" && raw.bucket.trim()
                ? raw.bucket.trim()
                : "open";
        const workspace =
          typeof raw.workspace === "string" && raw.workspace.trim()
            ? raw.workspace.trim()
            : source.workspace;
        items.push({
          id: raw.id,
          title: raw.title.trim(),
          ...(typeof raw.kind === "string" && raw.kind.trim() ? { kind: raw.kind.trim() } : {}),
          status: statusRaw,
          ...(typeof raw.stage === "string" && raw.stage.trim() ? { stage: raw.stage.trim() } : {}),
          ...(typeof raw.realization === "string" && raw.realization.trim()
            ? { realization: raw.realization.trim() }
            : {}),
          ...(typeof raw.acceptance === "string" && raw.acceptance.trim()
            ? { acceptance: raw.acceptance.trim() }
            : {}),
          ...(workspace ? { workspace } : {}),
          project: source.project,
          journalOfRecord: source.trackDir,
          ...(typeof raw.accountable === "string" && raw.accountable.trim()
            ? { accountable: raw.accountable.trim() }
            : {}),
          ...(actorIds.length > 0 ? { actorIds: [...new Set(actorIds)] } : {}),
          ...(typeof raw.wpLabel === "string" && raw.wpLabel.trim()
            ? { wpLabel: raw.wpLabel.trim() }
            : {}),
          source: "track",
        });
      }
      const result: TrackJournalItemsResult = {
        items,
        degraded: false,
        revision,
      };
      if (statEventsRevision(source.trackDir) === revision) {
        this.#itemsCache.set(cacheKey, { revision, result });
      }
      return result;
    })().finally(() => {
      this.#itemsInFlight.delete(flightKey);
    });
    this.#itemsInFlight.set(flightKey, work);
    return work;
  }
}

function readBoundedUtf8(filePath: string, maxBytes = BOUNDED_READ_MAX_BYTES): string | undefined {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = readSync(fd, buf, 0, maxBytes + 1, 0);
    if (bytesRead > maxBytes) return undefined;
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // best effort
    }
  }
}

/** Longest uninterrupted slice of a store sweep before pending input is served. */
const STORE_SWEEP_SLICE_MS = 8;
/** A directory changed this recently may still change within one mtime tick. */
const STORE_DIR_SETTLED_MS = 2_000;
/** Bound on trusting a directory mtime alone: its files are re-checked (stat) this often. */
const STORE_DIR_RECHECK_MS = 30_000;

/** Yields to the event loop whenever the current slice of a sweep is spent. */
function sweepYielder(): () => Promise<void> {
  let sliceStart = performance.now();
  return async () => {
    if (performance.now() - sliceStart < STORE_SWEEP_SLICE_MS) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    sliceStart = performance.now();
  };
}

/** Identity of a file or directory state; undefined when it cannot be read. */
function pathStamp(path: string): { stamp: string; mtimeMs: number } | undefined {
  try {
    const st = statSync(path, { bigint: true });
    return {
      stamp: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`,
      mtimeMs: Number(st.mtimeNs / 1_000_000n),
    };
  } catch {
    return undefined;
  }
}

/** True when a listed file was removed before its read: it is absent, not unreadable. */
function hasVanished(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Last value derived from each file, kept for as long as the file is unchanged. */
class FileValueCache<T> {
  readonly #values = new Map<string, { stamp: string; value: T }>();
  read(path: string, load: () => T): T {
    const before = pathStamp(path);
    const cached = this.#values.get(path);
    if (before !== undefined && cached?.stamp === before.stamp) return cached.value;
    const value = load();
    // Keep only what was read from one settled state of the file.
    if (
      before !== undefined &&
      Date.now() - before.mtimeMs >= STORE_DIR_SETTLED_MS &&
      pathStamp(path)?.stamp === before.stamp
    ) {
      this.#values.set(path, { stamp: before.stamp, value });
    } else {
      this.#values.delete(path);
    }
    return value;
  }
}

const registryReadCache = new FileValueCache<ReturnType<typeof loadRegistry>>();
const instanceRolesCache = new FileValueCache<Map<string, string>>();
const mcpAttestationsCache = new FileValueCache<ReturnType<typeof readMcpAttestationsFromStore>>();

/** The registry parsed once per file state (the snapshot only reads it). */
function loadRegistryCached(path: string = resolveRegistryPath()): ReturnType<typeof loadRegistry> {
  return registryReadCache.read(path, () => loadRegistry(path));
}

function readMcpAttestationsCached(h2aRoot: string | undefined): ReturnType<typeof readMcpAttestationsFromStore> {
  if (!h2aRoot) return readMcpAttestationsFromStore(h2aRoot);
  return mcpAttestationsCache.read(join(h2aRoot, "registry", "mcp-delegations.jsonl"), () =>
    readMcpAttestationsFromStore(h2aRoot));
}

/**
 * Test seam: the presence reader is the single place that decides whether a
 * presence row belongs to THIS boot. Exported so a unit test can drive it with
 * fictitious records and an explicit boot id, without a live presence store.
 */
export const readPresenceWorkRecordsForTest = readPresenceWorkRecords;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type PresenceWorkRecord = {
  instance: string;
  local?: true;
  workspacePath?: string;
  name?: string;
  pid?: number;
  startedAt?: number;
  workStatus?: string;
  nativeSession?: string;
  tmuxSession?: string;
  role?: string;
  profile?: string;
};

function projectConductorSeats(
  root: string,
  srcRoot: string,
  records: readonly PresenceWorkRecord[],
  inventory: NativeInventory<NativeInventoryClient>,
  cwdBySession: ReadonlyMap<string, string>,
  opts: BuildLiveRightPanelSnapshotOptions,
): (groups: readonly RightPanelWorkspace[]) => readonly RightPanelWorkspace[] {
  const cache = conductorSeatCache(root, opts.readConductorSeats);
  const local = records.filter((record) => record.local);
  const pathsBySession = new Map(local.flatMap((record) => record.nativeSession && record.workspacePath
    ? [[record.nativeSession, record.workspacePath] as const] : []));
  const bindings = local.flatMap((record) => record.nativeSession
    ? [{ instance: record.instance, nativeSession: record.nativeSession }] : []);
  const observations = new Map<string, ReturnType<typeof cache.observe>>();

  return (groups) => {
    if (opts.signal?.aborted) return groups;
    const paths = new Set<string>();
    const targetsByGroup = groups.map((group) => {
      const targets = new Map<string, { project: string; aliases: Set<string>; sessionIds: Set<string> }>();
      if (group.readOnlyReason !== undefined || group.unsupportedSchemaVersion !== undefined) return targets;
      const add = (path: string, project?: string, sessionId?: string): void => {
        paths.add(path);
        const repo = cache.repo(path);
        if (!repo) return;
        let target = targets.get(repo.key);
        if (!target) {
          const repoProject = repo.path.startsWith(`${srcRoot}/`) ? relative(srcRoot, repo.path) : repo.path;
          target = { project: repoProject, aliases: new Set(), sessionIds: new Set() };
          targets.set(repo.key, target);
        }
        if (project && project !== target.project) target.aliases.add(project);
        if (sessionId) target.sessionIds.add(sessionId);
      };
      for (const project of group.members ?? []) add(resolve(srcRoot, project), project);
      for (const row of [...group.sessions, ...(group.pinned ?? [])]) {
        const id = "id" in row ? row.id : row.sessionId;
        const cwd = id === undefined ? undefined : cwdBySession.get(id) ?? pathsBySession.get(id);
        const projectPath = row.project ? resolve(srcRoot, row.project) : undefined;
        if (projectPath) add(projectPath, row.project);
        if (cwd && isAbsolute(cwd)) {
          const path = resolve(cwd);
          if (path !== projectPath) {
            const cwdRepo = cache.repo(path);
            const projectRepo = projectPath ? cache.repo(projectPath) : undefined;
            add(path, undefined, cwdRepo?.key !== projectRepo?.key ? id : undefined);
          }
        }
      }
      return targets;
    });
    cache.refresh(paths, bindings, opts.conductorSeatClock, opts.signal);

    const assignedTerminals = new Set<string>();
    const holdersByRepo = new Map<string, string | undefined>();
    return groups.map((group, index) => {
      const conductorSeats: RightPanelConductorSeat[] = [];
      for (const [key, { project, aliases, sessionIds }] of targetsByGroup[index]!) {
        const observation = observations.get(key) ?? cache.observe(key);
        if (!observation) continue;
        observations.set(key, observation);
        const { value, stale } = observation;
        if (value.reason === undefined && !value.conductor) continue;
        if (!holdersByRepo.has(key)) {
          const terminal = value.reason === undefined ? value.terminal : undefined;
          const owner = terminal && !assignedTerminals.has(terminal) ? resolveNativeOwner(terminal, inventory) : undefined;
          const sessionId = owner?.state === "found" && owner.session.status === "running" ? owner.session.id : undefined;
          if (sessionId) assignedTerminals.add(sessionId);
          holdersByRepo.set(key, sessionId);
        }
        const sessionId = holdersByRepo.get(key);
        conductorSeats.push({
          project, workspace: formatWorkspaceRepoName(project), stale,
          conductor: value.reason === undefined && value.conductor ? sanitizeSingleLine(value.conductor) : null,
          ...(aliases.size > 0 ? { projectAliases: [...aliases] } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(sessionIds.size > 0 ? { cwdSessionIds: [...sessionIds] } : {}),
        });
      }
      return conductorSeats.length > 0 ? { ...group, conductorSeats } : group;
    });
  };
}

const portfoliosConductorCache = new Map<string, Set<string>>();

function readPortfoliosConductorConvIdsCached(home: string): Set<string> {
  const cached = portfoliosConductorCache.get(home);
  if (cached) return cached;
  let result = new Set<string>();
  try {
    const candidates = [join(home, "src", "ubuntu", "portfolios", "portfolios.json")];
    for (const candidate of candidates) {
      try {
        const text = readFileSync(candidate, "utf8");
        const data = JSON.parse(text) as {
          portfolios?: Array<{ workspaces?: Array<{ convId?: unknown }> }>;
        };
        if (!Array.isArray(data.portfolios)) continue;
        const set = new Set<string>();
        for (const pf of data.portfolios) {
          for (const w of pf.workspaces ?? []) {
            if (typeof w.convId === "string" && w.convId.length > 0) set.add(w.convId);
          }
        }
        if (set.size > 0) {
          result = set;
          break;
        }
      } catch {
        continue;
      }
    }
  } catch {
    // best-effort read-only fallback, never fails the snapshot
  }
  portfoliosConductorCache.set(home, result);
  return result;
}

function readInstanceRolesFromStore(h2aRoot: string | undefined): ReadonlyMap<string, string> {
  if (!h2aRoot) return new Map();
  const instancesPath = join(h2aRoot, "registry", "instances.jsonl");
  return instanceRolesCache.read(instancesPath, () => parseInstanceRoles(instancesPath));
}

function parseInstanceRoles(instancesPath: string): Map<string, string> {
  const map = new Map<string, string>();
  const text = readBoundedUtf8(instancesPath);
  if (text === undefined) return map;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { instance?: unknown; roles?: unknown };
      if (typeof row.instance !== "string" || !INSTANCE_TOKEN_RE.test(row.instance)) continue;
      if (Array.isArray(row.roles) && row.roles.length > 0) {
        const normalized = normalizeDisplayRole(row.roles[0]);
        if (normalized) map.set(row.instance, normalized);
      }
    } catch {
      // Ignore malformed lines best-effort.
    }
  }
  return map;
}

export function buildManagerRoleMaps(groups: readonly LayoutGroup[]): {
  roleByConvId: Map<string, string>;
  profileByConvId: Map<string, string>;
} {
  const roleByConvId = new Map<string, string>();
  const profileByConvId = new Map<string, string>();
  for (const g of groups) {
    const managers = (g as { managers?: unknown }).managers;
    if (!Array.isArray(managers)) continue;
    for (const mgr of managers) {
      if (!mgr || typeof mgr !== "object") continue;
      const rec = mgr as { agentRef?: unknown; assignmentRef?: unknown; roleRef?: unknown; profileRef?: unknown };
      const role = normalizeDisplayRole(rec.roleRef);
      const profile = normalizeDisplayProfile(rec.profileRef);
      const supervisorConvId = rec.assignmentRef === g.supervisorAssignmentRef &&
        g.supervisorAssignmentRef !== undefined ? g.managerConvId : undefined;
      for (const key of [rec.agentRef, rec.assignmentRef, supervisorConvId]) {
        if (typeof key !== "string" || key.length === 0) continue;
        if (role && !roleByConvId.has(key)) roleByConvId.set(key, role);
        if (profile && !profileByConvId.has(key)) profileByConvId.set(key, profile);
      }
    }
  }
  for (const { managerConvId } of groups) {
    if (managerConvId && !roleByConvId.has(managerConvId)) {
      roleByConvId.set(managerConvId, "conductor");
    }
  }
  return { roleByConvId, profileByConvId };
}

export function projectWorkspaceAssignments(group: LayoutGroup | undefined): Pick<RightPanelWorkspace, "workspaceAssignments"> {
  if (group?.readOnlyReason !== undefined || !Array.isArray(group?.managers)) return {};
  const workspaceAssignments = group.managers.flatMap((manager) =>
    typeof manager?.targetWorkspaceId === "string"
      ? [{ targetWorkspaceId: manager.targetWorkspaceId, agentRef: manager.agentRef, assignmentRef: manager.assignmentRef }]
      : [],
  );
  return workspaceAssignments.length > 0 ? { workspaceAssignments } : {};
}

/** Presence texts by directory, each kept while its file is unchanged. */
const presenceTextCache = new Map<string, Map<string, { stamp: string; text: string | undefined }>>();

async function readPresenceWorkRecords(
  h2aRoot: string | undefined,
  nowMs: number,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  currentBootId: string | undefined = readBootId(),
  currentBootTimeMs: number | undefined = readBootTimeMs(),
): Promise<{ records: PresenceWorkRecord[]; degraded: boolean; known: boolean }> {
  if (!h2aRoot || !existsSync(h2aRoot)) {
    return { records: [], degraded: false, known: false };
  }
  const presenceDir = join(h2aRoot, "presence");
  const records: PresenceWorkRecord[] = [];
  let degraded = false;

  const envExpiry = Number.parseInt(env.H2A_SESSION_EXPIRY_MS ?? "", 10);
  const expiryMs =
    Number.isFinite(envExpiry) && envExpiry > 0
      ? envExpiry
      : DEFAULT_PRESENCE_EXPIRY_MS;

  if (existsSync(presenceDir)) {
    try {
      const files = (await readdir(presenceDir)).filter((file) => file.endsWith(".json"));
      // Bound outstanding reads while yielding for input and detach during a
      // sweep of the shared store, which can contain thousands of stale rows.
      const batchSize = 32;
      const known = presenceTextCache.get(presenceDir);
      const kept = new Map<string, { stamp: string; text: string | undefined }>();
      const yieldIfSpent = sweepYielder();
      for (let offset = 0; offset < files.length && !signal?.aborted; offset += batchSize) {
        await yieldIfSpent();
        const batch = await Promise.all(files.slice(offset, offset + batchSize).map(async (file) => {
          // Heartbeats replace their file: an unchanged stamp is an unchanged row.
          const stamp = pathStamp(join(presenceDir, file))?.stamp;
          const hit = known?.get(file);
          if (stamp !== undefined && hit?.stamp === stamp) {
            kept.set(file, hit);
            return hit.text;
          }
          try {
            const handle = await open(join(presenceDir, file), "r");
            try {
              const buffer = Buffer.allocUnsafe(BOUNDED_READ_MAX_BYTES + 1);
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
              const text = bytesRead <= BOUNDED_READ_MAX_BYTES ? buffer.toString("utf8", 0, bytesRead) : undefined;
              if (stamp !== undefined) kept.set(file, { stamp, text });
              return text;
            } finally {
              await handle.close();
            }
          } catch {
            return hasVanished(join(presenceDir, file)) ? null : undefined;
          }
        }));
        for (const text of batch) {
          if (text === null) continue;
          if (text === undefined) {
            degraded = true;
            continue;
          }
          try {
            const raw = JSON.parse(text) as {
              instance?: unknown;
              state?: unknown;
              heartbeatAt?: unknown;
              pid?: unknown;
              name?: unknown;
              startedAt?: unknown;
              mirroredAt?: unknown;
              workspace?: { path?: unknown };
              workStatus?: unknown;
              role?: unknown;
              roles?: unknown;
              profile?: unknown;
              bootId?: unknown;
              launchContext?: {
                nativePty?: { session?: unknown };
                tmux?: { session?: unknown };
              };
            };
            if (
              typeof raw.instance !== "string" ||
              !INSTANCE_TOKEN_RE.test(raw.instance) ||
              typeof raw.heartbeatAt !== "string"
            ) {
              degraded = true;
              continue;
            }
            const heartbeatMs = Date.parse(raw.heartbeatAt);
            if (!Number.isFinite(heartbeatMs)) {
              degraded = true;
              continue;
            }
            if (raw.state === "closed" || raw.state === "expired") continue;
            if (nowMs - heartbeatMs > expiryMs) continue;
            // A local record written during ANOTHER boot describes a process that
            // ended at the reboot: its pid may since have been recycled. Mirrored
            // records carry the origin's bootId and clock and are exempt; malformed
            // stamps never prove death; pre-rc.16 records without bootId fall back
            // to heartbeat/startedAt against system boot time (same clock epoch only).
            if (!raw.mirroredAt) {
              if (typeof raw.bootId === "string" && raw.bootId.length > 0) {
                if (recordedUnderAnotherBoot(raw.bootId, currentBootId)) continue;
              } else if (
                currentBootTimeMs !== undefined &&
                currentBootTimeMs > 0 &&
                nowMs >= currentBootTimeMs
              ) {
                const startedMs = typeof raw.startedAt === "string" ? Date.parse(raw.startedAt) : Number.NaN;
                const observedMs = Number.isFinite(heartbeatMs) && heartbeatMs > 0 ? heartbeatMs : startedMs;
                if (Number.isFinite(observedMs) && observedMs > 0 && observedMs < currentBootTimeMs) continue;
              }
            }
            if (
              !raw.mirroredAt &&
              typeof raw.pid === "number" &&
              (!Number.isInteger(raw.pid) || raw.pid <= 0 || !isPidAlive(raw.pid))
            ) {
              continue;
            }
            const presenceRole = normalizeDisplayRole(
              raw.role ?? (Array.isArray(raw.roles) ? raw.roles[0] : undefined),
            );
            const profile = normalizeDisplayProfile(raw.profile);
            records.push({
              instance: raw.instance,
              ...(raw.mirroredAt === undefined ? { local: true } : {}),
              ...(raw.mirroredAt === undefined && typeof raw.workspace?.path === "string" && isAbsolute(raw.workspace.path)
                ? { workspacePath: raw.workspace.path } : {}),
              ...(typeof raw.name === "string" ? { name: raw.name } : {}),
              ...(!raw.mirroredAt && typeof raw.pid === "number" ? { pid: raw.pid } : {}),
              ...(typeof raw.startedAt === "string" ? { startedAt: Date.parse(raw.startedAt) } : {}),
              ...(typeof raw.workStatus === "string" ? { workStatus: raw.workStatus } : {}),
              ...(presenceRole !== undefined ? { role: presenceRole } : {}),
              ...(profile !== undefined ? { profile } : {}),
              ...(typeof raw.launchContext?.nativePty?.session === "string"
                ? { nativeSession: raw.launchContext.nativePty.session }
                : {}),
              ...(typeof raw.launchContext?.tmux?.session === "string"
                ? { tmuxSession: raw.launchContext.tmux.session }
                : {}),
            });
          } catch {
            degraded = true;
          }
        }
      }
      if (!signal?.aborted) presenceTextCache.set(presenceDir, kept);
    } catch {
      degraded = true;
    }
  }

  return { records, degraded, known: true };
}

export type PanelLiveSession = Readonly<{
  id: string;
  convId?: string | undefined;
  label: string;
  mission?: string | undefined;
  project: string;
  workspace?: string | undefined;
  scope?: string | undefined;
  cwd: string;
  tool: string;
  role?: string | undefined;
  profile?: string | undefined;
  mtimeMs: number;
  lastActivityAt?: number;
  status: RightPanelSessionStatus;
  displayedHere: boolean;
  controlledElsewhere: boolean;
  /** S2: the registry `convId` equals the plan-resolved `sid`. */
  resumeConversationVerified?: boolean | undefined;
  compatGuard: boolean;
  draftCapability: RightPanelDraftCapabilityState;
  draftRecovery: RightPanelDraftRecoveryState;
  delegatedNames?: readonly string[];
  delegatedChildren?: readonly RightPanelDelegatedChild[];
  delegatedDegraded?: boolean;
  delegatedDegradedReason?: string | undefined;
  unmanaged?: boolean;
  unmanagedProcess?: RightPanelSession["unmanagedProcess"];
  readOnlyConversation?: RightPanelSession["readOnlyConversation"];
  identityDetails?: RightPanelSession["identityDetails"];
  stoppedByOwner?: boolean | undefined; stopOutcome?: string | undefined;
  ownerRestart?: RightPanelOwnerRestartDescriptor | undefined;
}>;

/**
 * De-capped, stable meta-workspace grouping (`PANEL §4.2`, `02-L0.5a` Step 1,
 * `ARCH.md §1 L1.1 & L1.3`):
 * - One tab per non-remote `LayoutConfig.groups` entry in config order, UNCAPPED
 *   and ALWAYS retained even when empty so every portfolio remains reachable.
 * - Each configured group carries its canonical `groupKey` (`id:<ULID>` or
 *   `title:<Title>`) and `isConfiguredGroup: true`.
 * - All ungrouped projects land in ONE synthetic `other` tab (`view:other`,
 *   `isConfiguredGroup: false`), ordered by project name.
 * - Each live session appears in at most one tab.
 */
export function groupPanelSessions(
  sessions: readonly PanelLiveSession[],
  cfg: LayoutConfig,
): RightPanelWorkspace[] {
  const byProject = new Map<string, PanelLiveSession[]>();
  for (const s of sessions) {
    const arr = byProject.get(s.project) ?? [];
    arr.push(s);
    byProject.set(s.project, arr);
  }

  const toRow = (s: PanelLiveSession): RightPanelSession => ({
    id: s.id,
    ...(s.convId !== undefined ? { convId: s.convId } : {}),
    label: s.label,
    ...(s.mission ? { mission: s.mission } : {}),
    status: s.status,
    displayedHere: s.displayedHere,
    controlledElsewhere: s.controlledElsewhere,
    compatGuard: s.compatGuard,
    draftCapability: s.draftCapability,
    draftRecovery: s.draftRecovery,
    mtimeMs: s.mtimeMs,
    ...activityTime(s.lastActivityAt),
    ...(s.resumeConversationVerified !== undefined
      ? { resumeConversationVerified: s.resumeConversationVerified }
      : {}),
    ...(s.delegatedNames !== undefined ? { delegatedNames: s.delegatedNames } : {}),
    ...(s.delegatedChildren !== undefined ? { delegatedChildren: s.delegatedChildren } : {}),
    ...(s.delegatedDegraded !== undefined ? { delegatedDegraded: s.delegatedDegraded } : {}),
    ...(s.delegatedDegradedReason !== undefined
      ? { delegatedDegradedReason: s.delegatedDegradedReason }
      : {}),
    project: s.project,
    ...(s.project ? { workspace: s.workspace ?? formatWorkspaceRepoName(s.project) } : {}),
    ...(s.scope !== undefined ? { scope: s.scope } : {}),
    tool: s.tool,
    ...(s.unmanaged === true ? { unmanaged: true } : {}),
    ...(s.unmanagedProcess ? { unmanagedProcess: s.unmanagedProcess } : {}),
    ...(s.readOnlyConversation !== undefined ? { readOnlyConversation: s.readOnlyConversation } : {}),
    ...(s.identityDetails !== undefined ? { identityDetails: s.identityDetails } : {}),
    ...(s.role !== undefined ? { role: s.role } : {}),
    ...(s.profile !== undefined ? { profile: s.profile } : {}),
    ...(s.stoppedByOwner ? { stoppedByOwner: true } : {}), ...(s.ownerRestart ? { ownerRestart: s.ownerRestart } : {}),
    ...(s.stopOutcome !== undefined ? { stopOutcome: s.stopOutcome } : {}),
  });

  const sortWithinProject = (arr: readonly PanelLiveSession[]): PanelLiveSession[] =>
    arr
      .slice()
      .sort((a, b) => a.label.localeCompare(b.label, "en") || a.id.localeCompare(b.id, "en"));

  const groupedProjects = new Set<string>();
  const workspaces: RightPanelWorkspace[] = [];

  for (let idx = 0; idx < cfg.groups.length; idx += 1) {
    const g = cfg.groups[idx]!;
    if (g.remote) continue;
    const rows: RightPanelSession[] = [];
    for (const project of g.projects ?? []) {
      groupedProjects.add(project);
      const projSessions = byProject.get(project);
      if (!projSessions) continue;
      for (const s of sortWithinProject(projSessions)) {
        rows.push(toRow(s));
      }
    }
    const unsupportedSv = isUnsupportedLayoutGroupVersion(g)
      ? typeof g.schemaVersion === "number"
        ? g.schemaVersion
        : -1
      : undefined;
    workspaces.push({
      title: g.title,
      groupKey: layoutGroupKey(g, idx),
      ...(isValidUlid(g.id) ? { groupId: g.id } : {}),
      ...(isValidUlid(g.parentGroupId) ? { parentGroupId: g.parentGroupId } : {}),
      isConfiguredGroup: true,
      ...(g.permanent === true ? { permanent: true } : {}),
      ...(typeof g.managerConvId === "string" && g.managerConvId.length > 0 ? { managerConvId: g.managerConvId } : {}),
      ...(g.order !== undefined ? { order: g.order } : {}),
      ...(g.readOnlyReason !== undefined ? { readOnlyReason: g.readOnlyReason } : {}),
      ...(unsupportedSv !== undefined ? { unsupportedSchemaVersion: unsupportedSv } : {}),
      ...(g.open !== undefined ? { open: g.open } : {}),
      sessions: rows,
    });
  }

  const ungroupedProjects = [...byProject.keys()]
    .filter((p) => !groupedProjects.has(p))
    .sort((a, b) => a.localeCompare(b, "en"));

  if (ungroupedProjects.length > 0) {
    const otherRows: RightPanelSession[] = [];
    for (const project of ungroupedProjects) {
      for (const s of sortWithinProject(byProject.get(project)!)) {
        otherRows.push(toRow(s));
      }
    }
    workspaces.push({
      title: "other",
      groupKey: SYNTHETIC_OTHER_GROUP_KEY,
      isConfiguredGroup: false,
      sessions: otherRows,
    });
  }

  return workspaces;
}

async function connectReadOnlyHost(socketPath: string): Promise<NativeTerminalClient> {
  const identity = await inspectPrivateNativeTerminalSocket(socketPath);
  const client = await NativeTerminalClient.connect(socketPath);
  try {
    const ping = await client.ping();
    if (
      ping.protocolVersion !== NATIVE_TERMINAL_PROTOCOL_VERSION ||
      !ping.generation?.trim() ||
      !Number.isSafeInteger(ping.hostPid) ||
      ping.hostPid <= 0 ||
      !sameNativeTerminalSocket(
        identity,
        await inspectPrivateNativeTerminalSocket(socketPath),
      )
    ) {
      throw new Error("native host handshake invalid");
    }
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

async function collectDefaultNativeInventory(): Promise<NativeInventory> {
  return collectNativeInventory(knownNativeTerminalSocketPaths(), connectReadOnlyHost);
}

/** Read the legacy parking group as a filter without changing config.json. */
export function resolvePanelLayout(config: RemoteCliConfig | undefined): LayoutConfig & { inactiveProjects: string[] } {
  const layout = normalizeLayoutConfig(config?.layout);
  const inactive = new Set(layout.inactiveProjects);
  const groups = layout.groups.filter((group) => {
    if (group.title !== "Inactifs" || group.id !== undefined || group.schemaVersion !== undefined ||
        group.remote || group.permanent || group.readOnlyReason !== undefined ||
        (group.pinned?.length ?? 0) > 0) return true;
    for (const project of group.projects ?? []) inactive.add(project);
    return false;
  });
  return { ...layout, groups, inactiveProjects: [...inactive] };
}

/**
 * Normalize a pinned session run name so it matches `h2a run --name <slug>`
 * (`assertSafeName`: `[A-Za-z0-9_-]`, max 64 chars) AND `localSessionName(slugify(slug))`
 * preserving case (e.g. `K8s` -> `K8s` / `h2a-K8s`, `My App` -> `My-App` / `h2a-My-App`).
 */
export function safePinnedRunSlug(raw: string): string {
  const slug = slugify(raw)
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return slug || "session";
}

/** Synthetic view key for the transversal `Inactifs` filter (`ARCH.md §1 L3.5 & §2`). */
export const SYNTHETIC_INACTIFS_GROUP_KEY = "view:inactifs";

/**
 * Resolve the exact `group.pinned` entries (`ARCH.md §2`: `LocalPin`) into
 * panel rows. When `group.pinned` is absent, returns zero pins (never invents
 * pins from registry/history). Never substitutes another conversation by label
 * or position. Honors `stopped-by-owner` even on `P0` (`ARCH.md §1 L3.1`).
 */
function resolveRoleMaps(args: {
  h2aRoot: string | undefined;
  registryEntries: readonly RegistryEntry[];
  presenceRecords: readonly PresenceWorkRecord[];
  groups: readonly LayoutGroup[];
}): {
  roleBySessionId: Map<string, string>;
  roleByConvId: Map<string, string>;
  profileBySessionId: Map<string, string>;
  profileByConvId: Map<string, string>;
  instancesBySessionId: Map<string, string[]>;
} {
  const instanceRoles = readInstanceRolesFromStore(args.h2aRoot);
  const { roleByConvId, profileByConvId } = buildManagerRoleMaps(args.groups);
  const roleBySessionId = new Map<string, string>();
  const profileBySessionId = new Map<string, string>();
  const instancesBySessionId = new Map<string, string[]>();

  for (const rec of args.presenceRecords) {
    const resolvedRole = rec.role ?? instanceRoles.get(rec.instance);
    if (resolvedRole) roleBySessionId.set(rec.instance, resolvedRole);
    if (rec.profile) profileBySessionId.set(rec.instance, rec.profile);
    for (const sid of [rec.nativeSession, rec.tmuxSession]) {
      if (!sid) continue;
      const list = instancesBySessionId.get(sid) ?? [];
      if (!list.includes(rec.instance)) list.push(rec.instance);
      instancesBySessionId.set(sid, list);
      if (resolvedRole && !roleBySessionId.has(sid)) {
        roleBySessionId.set(sid, resolvedRole);
      }
      if (rec.profile && !profileBySessionId.has(sid)) profileBySessionId.set(sid, rec.profile);
    }
  }

  for (const [instance, instanceRole] of instanceRoles) {
    if (!roleBySessionId.has(instance)) roleBySessionId.set(instance, instanceRole);
  }

  for (const entry of args.registryEntries) {
    const entryRole = normalizeDisplayRole(entry.role);
    const managedName =
      entry.tmuxSession ??
      (entry.id.startsWith("h2a-") ? entry.id : localSessionName(entry.id));
    const inactiveInstanceRole =
      instanceRoles.get(entry.id) ??
      instanceRoles.get(managedName) ??
      (entry.convId ? instanceRoles.get(entry.convId) : undefined);
    if (entry.convId) {
      const convRole =
        roleByConvId.get(entry.convId) ??
        roleBySessionId.get(managedName) ??
        roleBySessionId.get(entry.id) ??
        inactiveInstanceRole ??
        entryRole;
      if (convRole) roleByConvId.set(entry.convId, convRole);
      const profile = profileBySessionId.get(managedName) ?? profileBySessionId.get(entry.id);
      if (profile && !profileByConvId.has(entry.convId)) profileByConvId.set(entry.convId, profile);
    }
    const seedRole = (entry.convId ? roleByConvId.get(entry.convId) : undefined) ??
      entryRole ?? inactiveInstanceRole;
    if (seedRole) {
      if (!roleBySessionId.has(entry.id)) roleBySessionId.set(entry.id, seedRole);
      if (!roleBySessionId.has(managedName)) roleBySessionId.set(managedName, seedRole);
    }
  }

  return { roleBySessionId, roleByConvId, profileBySessionId, profileByConvId, instancesBySessionId };
}

function sessionProfile(
  maps: Pick<ReturnType<typeof resolveRoleMaps>, "profileByConvId" | "profileBySessionId">,
  sessionId: string,
  convId: string | undefined,
): { profile?: string } {
  const profile = (convId ? maps.profileByConvId.get(convId) : undefined) ??
    maps.profileBySessionId.get(sessionId);
  return profile === undefined ? {} : { profile };
}

/**
 * inc5-5 (gap 1): a live session that runs a pinned conversation takes the
 * placement of its pin: the pin project (so it is grouped under the pin
 * portfolio and workspace, never under `other`) and its resolved role and profile.
 * Sessions without a pin are returned unchanged.
 */
export function placeLiveSessionsUnderPins(
  sessions: readonly PanelLiveSession[],
  pinnedRows: ReadonlyArray<readonly RightPanelPinnedRow[]>,
): PanelLiveSession[] {
  const bySessionId = new Map<string, RightPanelPinnedRow>();
  const byConvId = new Map<string, RightPanelPinnedRow>();
  for (const rows of pinnedRows) {
    for (const pin of rows) {
      if (pin.sessionId !== undefined && !bySessionId.has(pin.sessionId)) {
        bySessionId.set(pin.sessionId, pin);
      }
      if (!byConvId.has(pin.convId)) byConvId.set(pin.convId, pin);
    }
  }
  if (bySessionId.size === 0 && byConvId.size === 0) return [...sessions];
  return sessions.map((s) => {
    const pin = bySessionId.get(s.id) ?? (s.convId !== undefined ? byConvId.get(s.convId) : undefined);
    if (pin === undefined) return s;
    return {
      ...s,
      ...(pin.project !== undefined ? { project: pin.project } : {}),
      ...(pin.role !== undefined ? { role: pin.role } : {}),
      ...(pin.profile !== undefined ? { profile: pin.profile } : {}),
    };
  });
}

export function resolvePinnedRowsForGroup(args: {
  paneReceipts?: ReturnType<typeof readPaneReceipts>;
  group: LayoutGroup;
  home: string;
  registryEntries: readonly RegistryEntry[];
  liveByConvId?: ReadonlyMap<string, RightPanelSession>;
  externalByConvId?: ReadonlyMap<string, ExternalActiveWriter>;
  roleByConvId?: ReadonlyMap<string, string>;
  profileByConvId?: ReadonlyMap<string, string>;
  forceGateway?: "gateway" | "direct";
  /** True when projecting from a local seed/cache (marks rows non-authorizing). */
  cached?: boolean;
  /**
   * Kernel boot id the panel runs under (`readBootId`). A `restorePolicy:
   * "manual"` stamp written by an earlier boot is a restore-plan artifact,
   * not an owner decision: such a pin must render interrupted, not "arrêt
   * manuel" (see `isEntryStoppedByOwner`). Undefined keeps the older rule.
   */
  currentBootId?: string | undefined;
}): {
  readonly pinned: readonly RightPanelPinnedRow[];
  readonly unsupportedSchemaVersion?: number;
} {
  const {
    group,
    home,
    registryEntries,
    liveByConvId,
    externalByConvId,
    forceGateway,
    cached,
  } = args;
  if (isUnsupportedLayoutGroupVersion(group)) {
    const sv = typeof group.schemaVersion === "number" ? group.schemaVersion : -1;
    return { pinned: [], unsupportedSchemaVersion: sv };
  }
  if (!Array.isArray(group.pinned) || group.pinned.length === 0) {
    return { pinned: [] };
  }
  const localRoles = args.roleByConvId === undefined || args.profileByConvId === undefined
    ? buildManagerRoleMaps([group])
    : undefined;
  const roleByConvId = args.roleByConvId ?? localRoles?.roleByConvId;
  const profileByConvId = args.profileByConvId ?? localRoles?.profileByConvId;

  // Index most-recent registry entry per exact convId (local entries).
  const latestByConvId = new Map<string, RegistryEntry>();
  const rankMs = (e: RegistryEntry): number =>
    Date.parse(e.lastSeenAt ?? e.enrolledAt ?? "") || 0;
  for (const entry of registryEntries) {
    if (!entry.convId) continue;
    const prev = latestByConvId.get(entry.convId);
    if (!prev || rankMs(entry) >= rankMs(prev)) {
      latestByConvId.set(entry.convId, entry);
    }
  }

  const launchOpts = forceGateway ? { forceGateway } : {};
  const srcRoot = join(home, "src");
  const claudeProjectsDir = join(home, ".claude", "projects");

  // inc5-5 (gap 1): a pin belongs to its portfolio. When the latest registry row
  // of a conversation drifted outside the portfolio projects (the agent moved
  // into a scratch worktree and a hook row recorded that cwd), the pin keeps
  // the most recent row whose cwd IS a project of the portfolio, or else the
  // portfolio project that encloses the drifted cwd. Placement (portfolio,
  // workspace, role) and the relaunch cwd follow that pin cwd.
  const groupProjectSet = new Set(
    (group.projects ?? []).map((p) => p.replace(/\/+$/, "")).filter((p) => p.length > 0),
  );
  const groupRepoSet = new Set(
    [...groupProjectSet].map((p) => formatWorkspaceRepoName(p).toLowerCase()).filter(Boolean),
  );
  const projectInGroup = (project: string | undefined): boolean =>
    project !== undefined &&
    (groupProjectSet.has(project) ||
      groupRepoSet.has(formatWorkspaceRepoName(project).toLowerCase()));
  const homeRowByConvId = new Map<string, RegistryEntry>();
  if (groupProjectSet.size > 0) {
    for (const entry of registryEntries) {
      if (!entry.convId || typeof entry.cwd !== "string") continue;
      if (!projectInGroup(projectForCwd(srcRoot, entry.cwd))) continue;
      const prev = homeRowByConvId.get(entry.convId);
      if (!prev || rankMs(entry) >= rankMs(prev)) homeRowByConvId.set(entry.convId, entry);
    }
  }
  const enclosingGroupProject = (cwd: string): string | undefined => {
    const proj = projectForCwd(srcRoot, cwd);
    if (proj === undefined) return undefined;
    let best: string | undefined;
    for (const p of groupProjectSet) {
      if (proj.startsWith(`${p}/`) && (best === undefined || p.length > best.length)) best = p;
    }
    return best;
  };
  /** Pin cwd: the latest row cwd, unless it drifted outside the portfolio. */
  const pinCwdFor = (convId: string, latest: RegistryEntry | undefined): string | undefined => {
    const cwd = latest?.cwd;
    if (cwd === undefined || groupProjectSet.size === 0) return cwd;
    if (projectInGroup(projectForCwd(srcRoot, cwd))) return cwd;
    const homeRow = homeRowByConvId.get(convId);
    if (homeRow !== undefined) return homeRow.cwd;
    const enclosing = enclosingGroupProject(cwd);
    return enclosing !== undefined ? join(srcRoot, enclosing) : cwd;
  };

  const uniqueGroupWorkspace = (() => {
    const projs = group.projects ?? [];
    if (projs.length === 0) return undefined;
    const collapsed = [...new Set(projs.map((p) => formatWorkspaceRepoName(p)).filter(Boolean))];
    return collapsed.length === 1 ? (projs.length === 1 ? projs[0] : collapsed[0]) : undefined;
  })();

  const topLevelWorkspaceProjects: string[] = (() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const proj of group.projects ?? []) {
      const repo = formatWorkspaceRepoName(proj);
      if (!repo || seen.has(repo.toLowerCase())) continue;
      seen.add(repo.toLowerCase());
      out.push(proj);
    }
    return out;
  })();

  const portfoliosConductorConvIds = readPortfoliosConductorConvIdsCached(home);

  const managerWorkspaceByConvId = new Map<string, string>();
  const managerRoleByWorkspace = new Map<string, string>();
  {
    const managers = (group as { managers?: unknown }).managers;
    if (Array.isArray(managers)) {
      managers.forEach((mgr: unknown, mgrIndex: number) => {
        if (!mgr || typeof mgr !== "object") return;
        const rec = mgr as {
          agentRef?: unknown;
          assignmentRef?: unknown;
          roleRef?: unknown;
          targetWorkspaceId?: unknown;
          restoreTarget?: unknown;
        };
        const ws =
          (rec.restoreTarget &&
          typeof rec.restoreTarget === "object" &&
          typeof (rec.restoreTarget as { workspaceId?: unknown }).workspaceId === "string"
            ? ((rec.restoreTarget as { workspaceId: string }).workspaceId as string)
            : undefined) ??
          (typeof rec.targetWorkspaceId === "string" ? (rec.targetWorkspaceId as string) : undefined);
        const role = normalizeDisplayRole(rec.roleRef);
        for (const key of [rec.agentRef, rec.assignmentRef]) {
          if (typeof key === "string" && key.length > 0 && ws) {
            if (!managerWorkspaceByConvId.has(key)) managerWorkspaceByConvId.set(key, ws);
          }
        }
        if (ws && role) {
          const repoKey = formatWorkspaceRepoName(ws).toLowerCase();
          if (repoKey && !managerRoleByWorkspace.has(repoKey)) {
            managerRoleByWorkspace.set(repoKey, role);
          }
          if (!managerRoleByWorkspace.has(ws.toLowerCase())) {
            managerRoleByWorkspace.set(ws.toLowerCase(), role);
          }
        }
        void mgrIndex;
      });
    }
  }

  const pinned: RightPanelPinnedRow[] = group.pinned.map((pin, pinIndex) => {
    const reg = latestByConvId.get(pin.convId);
    const pinCwd = pinCwdFor(pin.convId, reg);
    const regProject =
      pinCwd !== undefined
        ? (projectForCwd(srcRoot, pinCwd) ?? formatWorkspaceRepoName(pinCwd))
        : undefined;
    const pinRawRunName =
      reg !== undefined
        ? reg.tmuxSession !== undefined
          ? reg.tmuxSession.startsWith("h2a-")
            ? reg.tmuxSession.slice(4)
            : (reg.label ?? pin.label)
          : isManagedLocalKind(reg.kind)
            ? reg.id.startsWith("h2a-")
              ? reg.id.slice(4)
              : reg.id
            : (reg.label ?? pin.label)
        : pin.label;
    const pinRunSlug = safePinnedRunSlug(pinRawRunName);
    const pinManagedName = localSessionName(slugify(pinRunSlug));
    const ownerStop = isConversationStoppedByOwner(
      registryEntries,
      {
        convId: pin.convId,
        id: pinRunSlug,
        managedName: reg?.tmuxSession ?? pinManagedName,
      },
      { currentBootId: args.currentBootId },
    );
    const live = liveByConvId?.get(pin.convId);
    const managerWorkspace = managerWorkspaceByConvId.get(pin.convId);
    const labelMatchProject = (() => {
      const needle = pin.label.trim().toLowerCase();
      if (!needle) return undefined;
      for (const proj of group.projects ?? []) {
        if (formatWorkspaceRepoName(proj).toLowerCase() === needle) return proj;
        if (proj.toLowerCase() === needle) return proj;
      }
      return undefined;
    })();
    const positionalProject = topLevelWorkspaceProjects[pinIndex];
    const firstProject = topLevelWorkspaceProjects[0] ?? group.projects?.[0];

    // Fast bounded lookup under group.projects only (no full-disk scan) so live,
    // stopped-by-owner, active-elsewhere, and scan pins keep identical workspace
    // placement without jumping between initial shell and hydrated state.
    let transcriptCwd: string | undefined;
    if (reg === undefined && live?.project === undefined) {
      const matched: string[] = [];
      for (const proj of group.projects ?? []) {
        const cwd = join(srcRoot, proj);
        const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
        if (existsSync(join(claudeProjectsDir, encoded, `${pin.convId}.jsonl`))) {
          matched.push(cwd);
        }
      }
      if (matched.length === 1) transcriptCwd = matched[0];
    }
    const transcriptProject = transcriptCwd
      ? (projectForCwd(srcRoot, transcriptCwd) ?? formatWorkspaceRepoName(transcriptCwd))
      : undefined;
    // A live session started outside the portfolio (older relaunch in a
    // drifted cwd) does not move the pin out of its portfolio either.
    const liveProject =
      live?.project !== undefined && (groupProjectSet.size === 0 || projectInGroup(live.project))
        ? live.project
        : undefined;
    const baseProject =
      liveProject ??
      regProject ??
      transcriptProject ??
      managerWorkspace ??
      labelMatchProject ??
      positionalProject ??
      uniqueGroupWorkspace ??
      firstProject ??
      live?.project;
    const baseWorkspace = baseProject
      ? (baseProject === liveProject ? live?.workspace : undefined) ?? formatWorkspaceRepoName(baseProject)
      : undefined;
    const workspaceRole =
      baseWorkspace !== undefined
        ? (managerRoleByWorkspace.get(baseWorkspace.toLowerCase()) ??
          (baseProject !== undefined
            ? managerRoleByWorkspace.get(baseProject.toLowerCase())
            : undefined))
        : undefined;
    const portfoliosRole = portfoliosConductorConvIds.has(pin.convId) ? "conductor" : undefined;
    const pinnedWorkspaceRole = baseWorkspace !== undefined ? "conductor" : undefined;
    const resolvedRole =
      normalizeDisplayRole(pin.role) ??
      roleByConvId?.get(pin.convId) ??
      normalizeDisplayRole(live?.role) ??
      (group.managerConvId === pin.convId ? "conductor" : undefined) ??
      normalizeDisplayRole(workspaceRole) ??
      portfoliosRole ??
      normalizeDisplayRole(reg?.role) ??
      pinnedWorkspaceRole;
    const profile = normalizeDisplayProfile(pin.profile) ??
      profileByConvId?.get(pin.convId) ??
      normalizeDisplayProfile(live?.profile);
    const commonFields = {
      convId: pin.convId,
      label: pin.label,
      ...(live?.tool ?? reg?.tool ? { tool: live?.tool ?? reg?.tool } : {}),
      ...(resolvedRole !== undefined ? { role: resolvedRole } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(baseProject !== undefined ? { project: baseProject } : {}),
      ...(baseWorkspace !== undefined ? { workspace: baseWorkspace } : {}),
      ...(cached === true ? { cached: true } : {}),
      ...(ownerStop.stoppedByOwner && args.cached !== true ? pinOwnerRestart(registryEntries, pin.convId, pinRunSlug,
        reg?.tmuxSession ?? pinManagedName, args.currentBootId, externalByConvId?.has(pin.convId) === true) : {}),
    };

    if (live !== undefined) {
      const receipt = args.paneReceipts?.filter(r => r.groupKey === layoutGroupKey(group) && r.cwd === reg?.cwd).at(-1);
      const prior = receipt && latestByConvId.get(receipt.convId);
      // The registry identifies the local scope by checkout path. Both signed runs must still map to it.
      const linked = receipt?.committed && !receipt.reverseOf && receipt.scope && receipt.localCloneKey && reg && prior &&
        !reg.endedAt && !group.remote && !group.readOnlyReason && !externalByConvId?.has(receipt.convId) &&
        receipt.replacement === pin.convId && reg.id === receipt.receiverRun && reg.tmuxSession === live.id &&
        prior.id === receipt.sourceRun && prior.cwd === receipt.cwd && !liveByConvId?.has(receipt.convId);
      return {
        ...commonFields,
        ...(linked && { previousConvId: receipt.convId }),
        sessionId: live.id,
        status: live.status,
        ...activityTime(live.lastActivityAt),
        ...(live.displayedHere !== undefined ? { displayedHere: live.displayedHere } : {}),
        ...(live.controlledElsewhere !== undefined
          ? { controlledElsewhere: live.controlledElsewhere }
          : {}),
        ...(ownerStop.stopIntentState === "effect.unknown"
          ? { stopOutcome: "effect.unknown" }
          : {}),
      };
    }

    // ARCH.md §1 L3.1: `stopped-by-owner` overrides even P0 (`permanent: true` /
    // `managerConvId`) until a successful explicit named resume. Emit zero
    // relaunch token so neither restore nor a click can relaunch it.
    if (ownerStop.stoppedByOwner) {
      return {
        ...commonFields,
        state: "ended",
        reason: "stopped-by-owner",
        stoppedByOwner: true,
        ...(ownerStop.stopIntentState !== undefined
          ? { stopOutcome: ownerStop.stopIntentState }
          : {}),
      };
    }

    const external = externalByConvId?.get(pin.convId);
    if (external !== undefined) {
      return {
        ...commonFields,
        state: "deferred",
        reason: "active ailleurs",
        activeElsewhere: external,
      };
    }

    if (reg !== undefined && resumeArgvVerified(reg.tool)) {
      const runSlug = pinRunSlug;
      const managedName = pinManagedName;
      const tab: LayoutTab = {
        cwd: pinCwd ?? reg.cwd,
        label: runSlug,
        tool: reg.tool,
        sid: pin.convId,
        origin: "registry",
        hostKind: "local-native",
        managedName,
        ...(reg.gatewayMode === "gateway" || reg.gatewayMode === "direct"
          ? { gatewayMode: reg.gatewayMode }
          : {}),
        ...(reg.gatewayProvenance === "explicit" ? { gatewayProvenance: "explicit" } : {}),
        ...(typeof reg.bare === "boolean" ? { bare: reg.bare } : {}),
      };
      const tokens = tabRunInvocation(tab, launchOpts);
      if (tokens) {
        return {
          ...commonFields,
          state: "deferred",
          relaunch: {
            args: [...tokens.args, "--no-attach"],
            env: [...tokens.env],
            cwd: tokens.cwd,
            name: managedName,
          },
        };
      }
    }

    if (transcriptCwd !== undefined) {
      const runSlug = safePinnedRunSlug(pin.label);
      const managedName = localSessionName(slugify(runSlug));
      const tab: LayoutTab = {
        cwd: transcriptCwd,
        label: runSlug,
        tool: "claude",
        sid: pin.convId,
        origin: "scan",
        hostKind: "local-native",
        managedName,
      };
      const tokens = tabRunInvocation(tab, launchOpts);
      if (tokens) {
        return {
          ...commonFields,
          state: "deferred",
          relaunch: {
            args: [...tokens.args, "--no-attach"],
            env: [...tokens.env],
            cwd: tokens.cwd,
            name: managedName,
          },
        };
      }
    }

    return {
      ...commonFields,
      reason: "unresolved-conversation",
    };
  });

  return { pinned };
}

export type RightPanelDraftDoubles = Readonly<{
  compatGuardForSession?: (sessionId: string) => boolean;
  draftCapabilityForSession?: (sessionId: string) => RightPanelDraftCapabilityState;
  draftRecoveryForSession?: (sessionId: string) => RightPanelDraftRecoveryState;
}>;

/**
 * Derive the local `(owner, nodeId)` snapshot partition key with zero network
 * calls (`ARCH.md §1 L3.3`). Changes to login/owner, node, visibility, or local
 * layout/stop revision produce a distinct key or revision so stale cached views
 * are invalidated immediately.
 */
export function resolveLocalSnapshotPartition(args: {
  env?: NodeJS.ProcessEnv;
  partition?: Partial<RightPanelSnapshotPartition>;
  layoutCfg?: LayoutConfig;
  registryEntries?: readonly RegistryEntry[];
}): RightPanelSnapshotPartition {
  const env = args.env ?? process.env;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const ownerKey =
    args.partition?.ownerKey?.trim() ||
    env.H2A_OWNER_KEY?.trim() ||
    env.H2A_LOGIN?.trim() ||
    `local:${uid}:${env.USER?.trim() || env.LOGNAME?.trim() || "owner"}`;
  const nodeId =
    args.partition?.nodeId?.trim() ||
    env.H2A_NODE_ID?.trim() ||
    hostname();
  const visibilityKey =
    args.partition?.visibilityKey?.trim() ||
    env.H2A_VISIBILITY?.trim() ||
    "owner-local";

  let revisionKey = args.partition?.revisionKey;
  if (revisionKey === undefined && (args.layoutCfg !== undefined || args.registryEntries !== undefined)) {
    const h = createHash("sha256");
    if (args.layoutCfg !== undefined) {
      h.update(JSON.stringify({
        panelSide: args.layoutCfg.panelSide,
        inactiveProjects: args.layoutCfg.inactiveProjects,
        groups: args.layoutCfg.groups.map((g, i) => ({
          k: layoutGroupKey(g, i),
          o: g.open !== false,
          p: g.permanent === true,
          r: g.readOnlyReason ?? "",
          sv: g.schemaVersion ?? 0,
          parentGroupId: g.parentGroupId,
          managerConvId: g.managerConvId,
          supervisorAssignmentRef: g.supervisorAssignmentRef,
          managers: g.managers,
          pins: Array.isArray(g.pinned) ? g.pinned.map((p) => [p?.convId, p?.role, p?.profile]) : [],
          projs: g.projects ?? [],
        })),
      }));
    }
    if (args.registryEntries !== undefined) {
      const currentBootId = readBootId();
      const stopSummary = args.registryEntries
        .filter((e) => isEntryStoppedByOwner(e, { currentBootId }) || e.restorePolicyRevision !== undefined)
        .map((e) => `${e.id}:${e.convId ?? ""}:${e.restorePolicy ?? ""}:${e.restorePolicyRevision ?? 0}:${e.stopIntent?.state ?? ""}`)
        .sort();
      h.update(JSON.stringify(stopSummary));
    }
    revisionKey = h.digest("hex").slice(0, 16);
  }
  return {
    ownerKey,
    nodeId,
    visibilityKey,
    ...(revisionKey !== undefined ? { revisionKey } : {}),
  };
}

export const SNAPSHOT_CACHE_TTL_MS = 60_000;
const SNAPSHOT_CACHE_WRITE_INTERVAL_MS = 15_000;
const SNAPSHOT_CACHE_MAX_BYTES = 4 * 1024 * 1024;

type ScanCacheSlot = {
  completedAtMs: number;
  visibilityKey: string;
  revisionKey: string;
  scanned: DiscoveredSession[];
};

const DEFAULT_PARTITION: RightPanelSnapshotPartition = {
  ownerKey: "default",
  nodeId: "local",
  visibilityKey: "owner-local",
  revisionKey: "",
};

/**
 * Partitioned transcript-scan cache (`ARCH.md §1 L3.3`):
 * - Partitioned by `(ownerKey, nodeId)` (+ `home`, `maxAgeMs`, optional project scope).
 * - Invalidated on 60 s TTL expiry (`>= 60_000 ms` or clock rollback) OR on
 *   login/owner, node, visibility, or revision change.
 * - Single-flight promise sharing per key (`#inFlightByKey`).
 * - NEVER marks warm before the read finishes (`completedAtMs` stamped only
 *   after the read resolves).
 */
export class TranscriptScanCache {
  readonly #slots = new Map<string, ScanCacheSlot>();
  readonly #inFlightByKey = new Map<string, Promise<DiscoveredSession[]>>();
  readonly #ttlMs: number;

  constructor(ttlMs = SNAPSHOT_CACHE_TTL_MS) {
    this.#ttlMs = ttlMs;
  }

  #slotKey(
    partition: RightPanelSnapshotPartition | undefined,
    home: string,
    maxAgeMs: number,
    scopeKey = "*",
  ): string {
    const p = partition ?? DEFAULT_PARTITION;
    return `${p.ownerKey}\u0000${p.nodeId}\u0000${home}\u0000${maxAgeMs}\u0000${scopeKey}`;
  }

  #slotMatches(
    slot: ScanCacheSlot | undefined,
    nowMs: number,
    partition?: RightPanelSnapshotPartition,
  ): slot is ScanCacheSlot {
    if (!slot) return false;
    if (nowMs < slot.completedAtMs || nowMs - slot.completedAtMs >= this.#ttlMs) {
      return false;
    }
    const p = partition ?? DEFAULT_PARTITION;
    if (slot.visibilityKey !== (p.visibilityKey ?? "owner-local")) return false;
    if (slot.revisionKey !== (p.revisionKey ?? "")) return false;
    return true;
  }

  invalidate(partition?: Partial<RightPanelSnapshotPartition>): void {
    if (!partition) {
      this.#slots.clear();
      return;
    }
    for (const [key, slot] of [...this.#slots.entries()]) {
      const [ownerKey, nodeId] = key.split("\u0000");
      const ownerMatch = partition.ownerKey === undefined || ownerKey === partition.ownerKey;
      const nodeMatch = partition.nodeId === undefined || nodeId === partition.nodeId;
      const visMatch =
        partition.visibilityKey === undefined || slot.visibilityKey === partition.visibilityKey;
      const revMatch =
        partition.revisionKey === undefined || slot.revisionKey === partition.revisionKey;
      if (ownerMatch && nodeMatch && visMatch && revMatch) {
        this.#slots.delete(key);
      }
    }
  }

  isWarm(
    nowMs: number,
    partition?: RightPanelSnapshotPartition,
    home?: string,
    maxAgeMs?: number,
    scopeKey = "*",
  ): boolean {
    if (home !== undefined && maxAgeMs !== undefined) {
      const key = this.#slotKey(partition, home, maxAgeMs, scopeKey);
      const slot = this.#slots.get(key);
      if (!this.#slotMatches(slot, nowMs, partition)) {
        if (slot !== undefined) this.#slots.delete(key);
        return false;
      }
      return true;
    }
    // Legacy/compact signature: warm iff any matching slot for this partition+scope is fresh.
    const p = partition ?? DEFAULT_PARTITION;
    const prefix = `${p.ownerKey}\u0000${p.nodeId}\u0000`;
    const suffix = `\u0000${scopeKey}`;
    for (const [key, slot] of [...this.#slots.entries()]) {
      if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
      if (this.#slotMatches(slot, nowMs, p)) return true;
      this.#slots.delete(key);
    }
    return false;
  }

  read(
    nowMs: number,
    maxAgeMs: number,
    home: string,
    reader: (maxAgeMs: number, home: string) => DiscoveredSession[],
    partition?: RightPanelSnapshotPartition,
  ): DiscoveredSession[] {
    const p = partition ?? DEFAULT_PARTITION;
    const key = this.#slotKey(p, home, maxAgeMs, "*");
    const existing = this.#slots.get(key);
    if (this.#slotMatches(existing, nowMs, p)) {
      return existing.scanned;
    }
    if (existing !== undefined) this.#slots.delete(key);
    const scanned = reader(maxAgeMs, home);
    this.#slots.set(key, {
      completedAtMs: nowMs,
      visibilityKey: p.visibilityKey ?? "owner-local",
      revisionKey: p.revisionKey ?? "",
      scanned,
    });
    return scanned;
  }

  async readAsync(
    nowMs: number,
    maxAgeMs: number,
    home: string,
    reader?: (
      maxAgeMs: number,
      home: string,
    ) => Promise<DiscoveredSession[]> | DiscoveredSession[],
    partition?: RightPanelSnapshotPartition,
  ): Promise<DiscoveredSession[]> {
    const p = partition ?? DEFAULT_PARTITION;
    const key = this.#slotKey(p, home, maxAgeMs, "*");
    const existing = this.#slots.get(key);
    if (this.#slotMatches(existing, nowMs, p)) {
      return existing.scanned;
    }
    if (existing !== undefined) this.#slots.delete(key);
    const inFlightKey = `${key}\u0000${p.visibilityKey ?? "owner-local"}\u0000${p.revisionKey ?? ""}`;
    const pending = this.#inFlightByKey.get(inFlightKey);
    if (pending) return pending;

    const work = (async (): Promise<DiscoveredSession[]> => {
      const scanned = await (reader
        ? reader(maxAgeMs, home)
        : discoverSessionsAsync(maxAgeMs, home));
      // Mark warm ONLY AFTER the read has completed (`ARCH.md §1 L3.3`).
      this.#slots.set(key, {
        completedAtMs: nowMs,
        visibilityKey: p.visibilityKey ?? "owner-local",
        revisionKey: p.revisionKey ?? "",
        scanned,
      });
      return scanned;
    })().finally(() => {
      if (this.#inFlightByKey.get(inFlightKey) === work) {
        this.#inFlightByKey.delete(inFlightKey);
      }
    });
    this.#inFlightByKey.set(inFlightKey, work);
    return work;
  }

  /**
   * Scoped single-flight per-portfolio transcript read (`ARCH.md §1 L3.3`):
   * if the full scan slot for this partition is already warm, filters it in
   * memory; otherwise reads ONLY `projects` with single-flight sharing per key.
   */
  async readForProjectsAsync(
    nowMs: number,
    maxAgeMs: number,
    home: string,
    projects: readonly string[],
    partition?: RightPanelSnapshotPartition,
    isAborted?: () => boolean,
  ): Promise<DiscoveredSession[]> {
    if (projects.length === 0) return [];
    const p = partition ?? DEFAULT_PARTITION;
    const projectSet = new Set(projects);
    const fullKey = this.#slotKey(p, home, maxAgeMs, "*");
    const fullSlot = this.#slots.get(fullKey);
    if (this.#slotMatches(fullSlot, nowMs, p)) {
      return fullSlot.scanned.filter((s) => projectSet.has(s.project));
    }
    const scopeKey = `projects:${[...projectSet].sort().join(",")}`;
    const key = this.#slotKey(p, home, maxAgeMs, scopeKey);
    const existing = this.#slots.get(key);
    if (this.#slotMatches(existing, nowMs, p)) {
      return existing.scanned;
    }
    if (existing !== undefined) this.#slots.delete(key);
    const inFlightKey = `${key}\u0000${p.visibilityKey ?? "owner-local"}\u0000${p.revisionKey ?? ""}`;
    const pending = this.#inFlightByKey.get(inFlightKey);
    if (pending) return pending;

    const work = (async (): Promise<DiscoveredSession[]> => {
      const scanned = await discoverSessionsForProjectsAsync(
        maxAgeMs,
        home,
        projectSet,
        16,
        isAborted,
      );
      if (!isAborted?.()) {
        this.#slots.set(key, {
          completedAtMs: nowMs,
          visibilityKey: p.visibilityKey ?? "owner-local",
          revisionKey: p.revisionKey ?? "",
          scanned,
        });
      }
      return scanned;
    })().finally(() => {
      if (this.#inFlightByKey.get(inFlightKey) === work) {
        this.#inFlightByKey.delete(inFlightKey);
      }
    });
    this.#inFlightByKey.set(inFlightKey, work);
    return work;
  }
}

type PersistedPartitionEntry = {
  ownerKey: string;
  nodeId: string;
  visibilityKey: string;
  revisionKey: string;
  savedAtMs: number;
  snapshot: RightPanelSnapshot;
};

/** Persist the portfolio and its visible lanes and pins for the first paint. */
function diskSnapshot(snapshot: RightPanelSnapshot): RightPanelSnapshot {
  return {
    cached: true,
    partition: snapshot.partition,
    workspaces: snapshot.workspaces.map((workspace) => {
      const {
        conductorSeats: _conductorSeats,
        restorable: _restorable,
        restorableHeader: _restorableHeader,
        unavailableReason: _unavailableReason,
        sessions,
        pinned,
        ...portfolio
      } = workspace;
      return {
        ...portfolio,
        sessions: sessions.map((session) => {
          const {
            mtimeMs: _mtimeMs,
            lastActivityAt: _lastActivityAt,
            identityDetails: _identityDetails,
            delegatedChildren: _delegatedChildren,
            delegatedNames: _delegatedNames,
            delegatedDegraded: _delegatedDegraded,
            delegatedDegradedReason: _delegatedDegradedReason,
            unmanagedProcess: _unmanagedProcess,
            ownerRestart: _ownerRestart,
            ...lane
          } = session;
          return lane;
        }),
        ...(pinned === undefined ? {} : {
          pinned: pinned.map((pin) => {
            const {
              lastActivityAt: _lastActivityAt,
              delegatedChildren: _delegatedChildren,
              delegatedDegraded: _delegatedDegraded,
              delegatedDegradedReason: _delegatedDegradedReason,
              ownerRestart: _ownerRestart,
              ...row
            } = pin;
            return row;
          }),
        }),
      };
    }),
    // Track outputs and attention indicators are rebuilt by the live refresh.
    decisions: [],
    attentionCount: 0,
    collapsedLit: false,
    degraded: false,
  };
}

function snapshotCacheDigest(entry: PersistedPartitionEntry): string {
  const { savedAtMs: _savedAtMs, snapshot, ...partition } = entry;
  const content = { ...partition, snapshot: diskSnapshot(snapshot) };
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

/**
 * Strip execution tokens and mark every workspace/row as non-authorizing cache
 * (`ARCH.md §1 L3.3`: cached rows NEVER authorize execution and NEVER satisfy
 * live readiness).
 */
export function sanitizeCachedSnapshot(snapshot: RightPanelSnapshot): RightPanelSnapshot {
  return {
    ...snapshot,
    cached: true,
    workspaces: snapshot.workspaces.map(({ conductorSeats: _conductorSeats, ...w }) => {
      const isClosed = w.open === false;
      const isQuarantined =
        w.unsupportedSchemaVersion !== undefined || w.readOnlyReason !== undefined;
      return {
        ...w,
        cached: true,
        loaded: isClosed || isQuarantined ? true : false,
        hydrationState: isQuarantined
          ? "quarantined"
          : isClosed
            ? "closed"
            : "loading",
        sessions: w.sessions.map(({ ownerRestart: _ownerRestart, ...s }) => s),
        ...(w.restorable !== undefined
          ? {
              restorable: w.restorable.map((row) => {
                const { relaunch: _stripped, ...rest } = row;
                return { ...rest, cached: true };
              }),
            }
          : {}),
        ...(w.pinned !== undefined
          ? {
              pinned: w.pinned.map((pin) => {
                const { relaunch: _stripped, ownerRestart: _ownerRestart, ...rest } = pin;
                return { ...rest, cached: true };
              }),
            }
          : {}),
      };
    }),
  };
}

/**
 * Local `(owner, nodeId)` partitioned snapshot cache (`ARCH.md §1 L3.3`).
 * Invalidates automatically on 60 s expiry, login/owner change, node change,
 * visibility change, or revision change. Returned rows are always sanitized
 * with `cached: true`, `loaded: false` (on open groups), and zero `relaunch`
 * authorization tokens.
 */
export class PartitionedSnapshotCache {
  readonly #entries = new Map<string, { entry: PersistedPartitionEntry; digest: string }>();
  readonly #filePath: string | undefined;
  readonly #ttlMs: number;
  readonly #writeIntervalMs: number;
  #persistedRevision: string;
  #writeTimer: ReturnType<typeof setTimeout> | undefined;
  #dirty = false;
  #closed = false;

  constructor(opts: { filePath?: string; ttlMs?: number; writeIntervalMs?: number } = {}) {
    this.#filePath = opts.filePath;
    this.#ttlMs = opts.ttlMs ?? SNAPSHOT_CACHE_TTL_MS;
    const interval = opts.writeIntervalMs ?? SNAPSHOT_CACHE_WRITE_INTERVAL_MS;
    this.#writeIntervalMs = Number.isInteger(interval) && interval > 0 && interval <= 2_147_483_647
      ? interval
      : SNAPSHOT_CACHE_WRITE_INTERVAL_MS;
    if (this.#filePath) {
      this.#loadFromDisk(this.#filePath);
    }
    this.#persistedRevision = this.#contentRevision();
  }

  #key(partition: RightPanelSnapshotPartition): string {
    return `${partition.ownerKey}\u0000${partition.nodeId}`;
  }

  #loadFromDisk(filePath: string): void {
    try {
      const st = lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > SNAPSHOT_CACHE_MAX_BYTES) return;
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
        version?: unknown;
        partitions?: Record<string, PersistedPartitionEntry>;
      };
      if (parsed?.version !== 1 || !parsed.partitions || typeof parsed.partitions !== "object") {
        return;
      }
      for (const [k, entry] of Object.entries(parsed.partitions)) {
        if (
          entry &&
          typeof entry.ownerKey === "string" &&
          typeof entry.nodeId === "string" &&
          typeof entry.savedAtMs === "number" &&
          entry.snapshot &&
          Array.isArray(entry.snapshot.workspaces)
        ) {
          const sanitized = { ...entry, snapshot: sanitizeCachedSnapshot(entry.snapshot) };
          this.#entries.set(k, { entry: sanitized, digest: snapshotCacheDigest(sanitized) });
        }
      }
    } catch {
      // Best-effort read-only cache load.
    }
  }

  #contentRevision(): string {
    const entries = [...this.#entries].map(([key, { digest }]) => JSON.stringify([key, digest]));
    return entries.sort().join("\n");
  }

  #scheduleWrite(): void {
    if (!this.#filePath || !this.#dirty || this.#writeTimer !== undefined) return;
    // Keep the first deadline so continuous changes cannot starve persistence.
    this.#writeTimer = setTimeout(() => {
      this.#writeTimer = undefined;
      this.#persistToDisk();
    }, this.#writeIntervalMs);
    this.#writeTimer.unref();
  }

  #persistToDisk(): void {
    if (!this.#filePath || !this.#dirty) return;
    const revision = this.#contentRevision();
    if (revision === this.#persistedRevision) {
      this.#dirty = false;
      return;
    }
    const dir = dirname(this.#filePath);
    const tmp = `${this.#filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    try {
      const payload = JSON.stringify({
        version: 1,
        partitions: Object.fromEntries([...this.#entries].map(([key, { entry }]) => [
          key, { ...entry, snapshot: diskSnapshot(entry.snapshot) },
        ])),
      });
      if (Buffer.byteLength(payload) > SNAPSHOT_CACHE_MAX_BYTES) {
        rmSync(this.#filePath, { force: true });
        this.#persistedRevision = revision;
        this.#dirty = false;
        return;
      }
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, payload, { flag: "wx", mode: 0o600, flush: false });
      renameSync(tmp, this.#filePath);
      this.#persistedRevision = revision;
      this.#dirty = false;
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#writeTimer);
    this.#writeTimer = undefined;
    this.#persistToDisk();
  }

  get(
    partition: RightPanelSnapshotPartition,
    nowMs: number,
  ): RightPanelSnapshot | undefined {
    const key = this.#key(partition);
    const entry = this.#entries.get(key)?.entry;
    if (!entry) return undefined;
    if (
      nowMs < entry.savedAtMs ||
      nowMs - entry.savedAtMs >= this.#ttlMs ||
      entry.visibilityKey !== (partition.visibilityKey ?? "owner-local") ||
      entry.revisionKey !== (partition.revisionKey ?? "")
    ) {
      this.#entries.delete(key);
      return undefined;
    }
    return sanitizeCachedSnapshot(entry.snapshot);
  }

  set(
    partition: RightPanelSnapshotPartition,
    nowMs: number,
    snapshot: RightPanelSnapshot,
  ): void {
    if (this.#closed) return;
    const key = this.#key(partition);
    const entry = {
      ownerKey: partition.ownerKey,
      nodeId: partition.nodeId,
      visibilityKey: partition.visibilityKey ?? "owner-local",
      revisionKey: partition.revisionKey ?? "",
      savedAtMs: nowMs,
      snapshot: sanitizeCachedSnapshot(snapshot),
    };
    const digest = this.#filePath ? snapshotCacheDigest(entry) : "";
    this.#dirty ||= this.#entries.get(key)?.digest !== digest;
    this.#entries.set(key, { entry, digest });
    this.#scheduleWrite();
  }

  invalidate(partition?: Partial<RightPanelSnapshotPartition>): void {
    if (this.#closed) return;
    if (!partition) {
      this.#dirty ||= this.#entries.size > 0;
      this.#entries.clear();
      this.#scheduleWrite();
      return;
    }
    for (const [key, { entry }] of this.#entries) {
      const ownerMatch = partition.ownerKey === undefined || entry.ownerKey === partition.ownerKey;
      const nodeMatch = partition.nodeId === undefined || entry.nodeId === partition.nodeId;
      const visMatch =
        partition.visibilityKey === undefined || entry.visibilityKey === partition.visibilityKey;
      const revMatch =
        partition.revisionKey === undefined || entry.revisionKey === partition.revisionKey;
      if (ownerMatch && nodeMatch && visMatch && revMatch) {
        this.#entries.delete(key);
        this.#dirty = true;
      }
    }
    this.#scheduleWrite();
  }
}

export type ProgressivePortfolioHydrationOptions = Readonly<{
  /** Preferred open portfolio title or groupKey to hydrate first. */
  initialTab?: string;
  /** Emitted lazily after each remaining portfolio finishes hydrating. */
  onPortfolioHydrated: (snapshot: RightPanelSnapshot) => void;
  /** Async transcript scan reader override (defaults to scoped `discoverSessionsForProjectsAsync`). */
  scanReaderAsync?: (maxAgeMs: number, home: string) => Promise<DiscoveredSession[]>;
  /** Stops background portfolio hydration once station exits or supersedes. */
  isAborted?: () => boolean;
  /** Pulls the next user-clicked portfolio key so clicked portfolios jump to the front (`ARCH.md §1 L3.3`). */
  popNextPriorityGroup?: () => string | undefined;
  /** Subscribe to wake the hydrator immediately when the owner clicks an unhydrated portfolio. */
  subscribePriority?: (wake: () => void) => () => void;
}>;

export type BuildLiveRightPanelSnapshotOptions = Readonly<{
  currentSessionId: string;
  home?: string;
  config?: RemoteCliConfig;
  registryPath?: string;
  h2aRoot?: string;
  readConductorSeats?: ConductorSeatReader;
  conductorSeatClock?: () => number;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
  seenDecisionKeys?: ReadonlySet<string>;
  signal?: AbortSignal;
  collectNative?: () => Promise<NativeInventory<NativeInventoryClient>>;
  listTmux?: () => Promise<HostViewSnapshot["tmux"]>;
  /**
   * Process/cwd probe for agent CLIs running outside h2a (tests inject a
   * synthetic table; the default reads `/proc` at most once per 5 s).
   */
  unmanagedProbe?: UnmanagedSessionProbe;
  /** Pane probe of the h2a tmux sessions (managed roots of the unmanaged scan). */
  listManagedTmuxPanes?: () => Promise<TmuxPaneProbeResult>;
  trackCache?: TrackJournalCache;
  trackSources?: readonly TrackProjectSource[];
  draftDoubles?: RightPanelDraftDoubles;
  /** S2: when present, the loader computes the station restore plan. */
  scanCache?: TranscriptScanCache;
  /** S2: transcript-scan reader (the station default is `discoverSessions`). */
  scanReader?: (maxAgeMs: number, home: string) => DiscoveredSession[];
  /** L3: hydrate active portfolio immediately and remaining open portfolios lazily one at a time. */
  progressivePortfolios?: ProgressivePortfolioHydrationOptions;
  /** L3.3: explicit `(owner, nodeId)` partition overrides (visibility / login / revision). */
  partition?: Partial<RightPanelSnapshotPartition>;
  /** L3.3: optional local `(owner, nodeId)` partitioned snapshot cache to update on hydration. */
  snapshotCache?: PartitionedSnapshotCache;
  /** Inc1 read-only lazy consultation mode: list layout.groups in order with pinned entries, zero cold scan. */
  consultationMode?: boolean;
  /** Optional probes for external active-writer detection (tmux, ~/.claude/sessions, /proc, registry). */
  activeWriterProbes?: ActiveWriterProbes;
  /** Optional incremental projector & read bounds for `<h2aRoot>/registry/subagents*.jsonl` (`ARCH.md §1 L2.1`). */
  subagentProjector?: SubagentRegistryProjector;
  subagentProjectorOptions?: SubagentProjectorOptions;
  /** S2: gateway posture passed to the station plan decisions. */
  forceGateway?: "gateway" | "direct";
  /**
   * inc5-6: reads the current screen of each running native session (read
   * only, bounded) and turns a CLI question into a red decision.
   */
  cliQuestions?: CliQuestionWatcher;
}>;

/**
 * inc5-6: questions the CLIs of running native sessions wait on, as red
 * decisions attributed to their session. Read only: output is read as an
 * observer through a dedicated read-only connection, nothing is ever written
 * to a session. Non-blocking: the screens are read by a background poll and
 * this call returns the last known questions (a snapshot is never delayed).
 */
export function readCliQuestionDecisions(args: {
  watcher: CliQuestionWatcher | undefined;
  inventory: NativeInventory<NativeInventoryClient>;
  registryEntries: readonly RegistryEntry[];
  /** Opens a read-only reader of one host (default: a fresh read-only connection). */
  open?: (socketPath: string) => Promise<CliQuestionHostReader>;
}): RightPanelDecision[] {
  const { watcher, inventory } = args;
  if (!watcher) return [];
  const profileById = new Map<string, string>();
  for (const entry of args.registryEntries) {
    const name =
      entry.tmuxSession ?? (entry.id.startsWith("h2a-") ? entry.id : localSessionName(entry.id));
    if (!profileById.has(name)) profileById.set(name, entry.tool);
  }
  const seen = new Map<string, number>();
  for (const s of inventory.sessions) seen.set(s.id, (seen.get(s.id) ?? 0) + 1);
  const inputs: Array<CliQuestionSessionInput & { socketPath: string }> = [];
  for (const s of inventory.sessions) {
    // Duplicate names are evidence of a conflict: never guess which one asks.
    if (seen.get(s.id) !== 1) continue;
    inputs.push({
      id: s.id,
      socketPath: s.socketPath,
      incarnation: s.incarnation,
      latestSeq: s.latestSeq,
      status: s.status,
      ...(s.cols !== undefined ? { cols: s.cols } : {}),
      ...(s.rows !== undefined ? { rows: s.rows } : {}),
      ...(profileById.has(s.id) ? { profile: profileById.get(s.id) } : {}),
    });
  }
  const found = watcher.latest(inputs);
  try {
    const openHost = args.open ?? connectReadOnlyHost;
    watcher.schedule(inputs, async (socketPath) => {
      await loadHeadlessTerminal();
      return await openHost(socketPath);
    });
  } catch {
    /* a failed schedule keeps the last known questions */
  }
  const out: RightPanelDecision[] = [];
  for (const [id, q] of found) {
    const what = q.text || (q.kind === "human-action" ? "action attendue" : "question en attente");
    out.push({
      id: `cli-question:${id}`,
      title: `${cliQuestionLabel(q.cli)} · ${what}`,
      kind: "question",
      outcome: "pending",
      level: "red",
      source: "cli-question",
      sessionId: id,
      revisionKey: `cli-question:${id}:${q.kind}:${q.text}`,
    });
  }
  return out;
}

function extractOwnerGateSession(title: string): string | undefined {
  const match = /\((?:session\s+)?([A-Za-z0-9_.:-]+)\)/i.exec(title);
  return match?.[1];
}

const OWNER_INBOX_DIR_RE = /^(?:owner|human(?:__.*)?|principal)$/i;
const OWNER_INSTANCE_RE = /^(?:owner|human(?::.*)?|principal)$/i;

function sanitizeSingleLine(raw: string, maxChars = 160): string {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const scalars = Array.from(cleaned);
  return scalars.length > maxChars
    ? `${scalars.slice(0, maxChars - 1).join("")}…`
    : cleaned;
}

function extractH2aQuestionText(body: Record<string, unknown>): string {
  const payload = body.payload;
  if (typeof payload === "string" && payload.trim()) return sanitizeSingleLine(payload);
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const p = payload as { question?: unknown; text?: unknown; title?: unknown };
    if (typeof p.question === "string" && p.question.trim()) return sanitizeSingleLine(p.question);
    if (typeof p.text === "string" && p.text.trim()) return sanitizeSingleLine(p.text);
    if (typeof p.title === "string" && p.title.trim()) return sanitizeSingleLine(p.title);
  }
  if (typeof body.question === "string" && body.question.trim()) {
    return sanitizeSingleLine(body.question);
  }
  if (typeof body.text === "string" && body.text.trim()) {
    return sanitizeSingleLine(body.text);
  }
  if (typeof body.title === "string" && body.title.trim()) {
    return sanitizeSingleLine(body.title);
  }
  return "(h2a question)";
}

type InboxQuestion = Readonly<{
  id: string;
  title: string;
  createdAt: string;
  actorInstance?: string | undefined;
  scope?: string | undefined;
}>;
/** What one envelope file contributes: nothing, a question, or an unreadable mark. */
type InboxFileFact = Readonly<{ degraded?: true; question?: InboxQuestion }>;
type InboxDirFacts = {
  stamp: string;
  settled: boolean;
  checkedAt: number;
  files: Map<string, { stamp: string; fact: InboxFileFact }>;
};
/** Facts of each inbox root, by recipient directory. */
const inboxFactsCache = new Map<string, Map<string, InboxDirFacts>>();

function inboxFileFact(text: string | undefined, recipientDir: string): InboxFileFact {
  if (text === undefined) return { degraded: true };
  try {
    const env = JSON.parse(text) as {
      protocol?: unknown;
      id?: unknown;
      type?: unknown;
      actor?: { instance?: unknown; role?: unknown; scope?: unknown };
      target?: { instance?: unknown; role?: unknown; scope?: unknown };
      body?: unknown;
      createdAt?: unknown;
    };
    if (
      env.protocol !== "sentropic.h2a" ||
      typeof env.id !== "string" ||
      env.id.length === 0 ||
      typeof env.type !== "string" ||
      !env.body ||
      typeof env.body !== "object" ||
      Array.isArray(env.body) ||
      typeof env.createdAt !== "string" ||
      !Number.isFinite(Date.parse(env.createdAt))
    ) {
      return { degraded: true };
    }
    const body = env.body as Record<string, unknown>;
    const isEscalate = env.type === "escalate";
    const isQuestionBody =
      body.kind === "question" ||
      body.type === "question" ||
      env.type === "question";
    const addressedToOwner =
      OWNER_INBOX_DIR_RE.test(recipientDir) ||
      env.target?.role === "PRINCIPAL" ||
      (typeof env.target?.instance === "string" &&
        OWNER_INSTANCE_RE.test(env.target.instance));
    if (!isEscalate && !(isQuestionBody && addressedToOwner)) return {};
    return {
      question: {
        id: env.id,
        title: extractH2aQuestionText(body),
        createdAt: env.createdAt,
        ...(typeof env.actor?.instance === "string" ? { actorInstance: env.actor.instance } : {}),
        ...(typeof env.actor?.scope === "string" && env.actor.scope.trim()
          ? { scope: env.actor.scope.trim() }
          : {}),
      },
    };
  } catch {
    return { degraded: true };
  }
}

/**
 * Read-only scan of `<h2aRoot>/inbox/` for h2a-message question sources
 * (`PANEL §4.3`, `PANEL:451`, `14-L1.md` Étape 3):
 * - Admits `escalate` envelopes and owner-addressed `question` envelopes.
 * - Zero writes, bounded 64 KiB reads, deduplicated by envelope id.
 * - Matches `actor.instance` to a unique live session without guessing.
 * - Reads each envelope once: envelopes are published by rename and removed by
 *   unlink, so an unchanged directory holds unchanged envelopes.
 */
async function readH2aMessageQuestions(
  h2aRoot: string | undefined,
  liveCandidates: readonly {
    readonly id: string;
    readonly project: string;
    readonly instances: readonly string[];
  }[],
): Promise<{ questions: RightPanelDecision[]; degraded: boolean }> {
  if (!h2aRoot || !existsSync(h2aRoot)) {
    return { questions: [], degraded: false };
  }
  const inboxRoot = join(h2aRoot, "inbox");
  if (!existsSync(inboxRoot)) {
    return { questions: [], degraded: false };
  }
  const seenIds = new Set<string>();
  const questions: RightPanelDecision[] = [];
  let degraded = false;
  const knownDirs = inboxFactsCache.get(inboxRoot);
  const keptDirs = new Map<string, InboxDirFacts>();
  const yieldIfSpent = sweepYielder();

  try {
    const dirEntries = readdirSync(inboxRoot, { withFileTypes: true });
    for (const entry of dirEntries) {
      if (!entry.isDirectory()) continue;
      const recipientDir = entry.name;
      const dirPath = join(inboxRoot, recipientDir);
      await yieldIfSpent();
      const known = knownDirs?.get(recipientDir);
      const dirStamp = pathStamp(dirPath);
      const nowMs = Date.now();
      let facts: InboxDirFacts;
      if (
        known !== undefined &&
        known.settled &&
        known.stamp === dirStamp?.stamp &&
        nowMs - known.checkedAt < STORE_DIR_RECHECK_MS
      ) {
        facts = known;
      } else {
        let files: string[];
        try {
          files = readdirSync(dirPath);
        } catch {
          degraded = true;
          continue;
        }
        facts = {
          stamp: dirStamp?.stamp ?? "",
          settled: dirStamp !== undefined && nowMs - dirStamp.mtimeMs >= STORE_DIR_SETTLED_MS,
          checkedAt: nowMs,
          files: new Map(),
        };
        for (const file of files) {
          if (!file.endsWith(".json")) continue;
          await yieldIfSpent();
          const path = join(dirPath, file);
          const stamp = pathStamp(path)?.stamp ?? "";
          const hit = known?.files.get(file);
          if (hit !== undefined && stamp !== "" && hit.stamp === stamp) {
            facts.files.set(file, hit);
            continue;
          }
          const text = readBoundedUtf8(path);
          if (text === undefined && hasVanished(path)) continue;
          facts.files.set(file, { stamp, fact: inboxFileFact(text, recipientDir) });
        }
      }
      keptDirs.set(recipientDir, facts);
      for (const { fact } of facts.files.values()) {
        if (fact.degraded) degraded = true;
        const question = fact.question;
        if (question === undefined || seenIds.has(question.id)) continue;
        seenIds.add(question.id);
        let sessionId: string | undefined;
        let workspace = question.scope;
        const actorInstance = question.actorInstance;
        if (actorInstance) {
          const matches = liveCandidates.filter(
            (c) => c.id === actorInstance || c.instances.includes(actorInstance),
          );
          if (matches.length === 1) {
            sessionId = matches[0]!.id;
            workspace = matches[0]!.project;
          }
        }
        questions.push({
          id: question.id,
          title: question.title,
          kind: "question",
          outcome: "pending",
          source: "h2a-message",
          createdAt: question.createdAt,
          ...(sessionId ? { sessionId } : {}),
          ...(workspace ? { workspace } : {}),
          revisionKey: `h2a-msg:${question.id}:${question.createdAt}:${question.title}`,
        });
      }
    }
    inboxFactsCache.set(inboxRoot, keptDirs);
  } catch {
    degraded = true;
  }

  return { questions, degraded };
}

/**
 * S2 classement du plan → ligne (plan 09-S2, table fermée, `ARCH.md §1 L1.1 & L1.2`).
 * Keyed by canonical `groupKey` (`id:<ULID>`, `title:<Title>`, or `view:other`).
 * Every row belonging to a closed portfolio is classified deferred with ZERO
 * relaunch tokens.
 */
function stationRestorableFromPlan(args: {
  layoutCfg: LayoutConfig;
  plan: RestorePlanResult;
  hostView: HostViewSnapshot;
  forceGateway?: "gateway" | "direct";
  /** Managed names carried as live lines: never listed as restorable (B-8). */
  liveManagedNames?: ReadonlySet<string>;
  /** Registry entries used to surface `effect.unknown` stop outcomes (`ARCH.md §1 L3.1`). */
  registryEntries?: readonly RegistryEntry[];
  currentBootId?: string | undefined;
}): Map<string, RightPanelRestorableRow[]> {
  const { layoutCfg, plan, hostView, forceGateway, liveManagedNames, registryEntries, currentBootId } = args;
  const launchOpts = forceGateway ? { forceGateway } : {};
  const closedGroupKeys = new Set<string>();
  const groupKeyByTitle = new Map<string, string>();
  const projectToGroupKey = new Map<string, string>();
  for (let idx = 0; idx < layoutCfg.groups.length; idx += 1) {
    const group = layoutCfg.groups[idx]!;
    if (group.remote) continue;
    const gKey = layoutGroupKey(group, idx);
    if (!isLayoutGroupOpen(group)) closedGroupKeys.add(gKey);
    if (!groupKeyByTitle.has(group.title)) groupKeyByTitle.set(group.title, gKey);
    for (const p of group.projects ?? []) {
      if (!projectToGroupKey.has(p)) projectToGroupKey.set(p, gKey);
    }
  }
  const groupKeyOfProject = (project: string | undefined): string => {
    if (project !== undefined) {
      const hit = projectToGroupKey.get(project);
      if (hit !== undefined) return hit;
    }
    return SYNTHETIC_OTHER_GROUP_KEY;
  };

  const decisionByTab = new Map<LayoutTab, TabLaunchDecision>();
  for (const window of planLayoutLaunch(plan.windows, hostView, launchOpts).windows) {
    for (const decision of window.decisions) decisionByTab.set(decision.tab, decision);
  }

  const relaunchTokens = (
    tab: LayoutTab,
  ): RightPanelRestorableRow["relaunch"] => {
    const tokens = tabRunInvocation(tab, launchOpts);
    if (!tokens) return undefined;
    return {
      args: [...tokens.args, "--no-attach"],
      env: [...tokens.env],
      cwd: tokens.cwd,
      ...(tab.managedName !== undefined ? { name: tab.managedName } : {}),
    };
  };

  const byGroupKey = new Map<string, RightPanelRestorableRow[]>();
  const push = (groupKey: string, row: RightPanelRestorableRow): void => {
    // Defense-in-depth (`ARCH.md §1 L1.2`): a closed portfolio NEVER hands out relaunch tokens.
    const safeRow: RightPanelRestorableRow = closedGroupKeys.has(groupKey)
      ? {
          key: row.key,
          label: row.label,
          ...(row.project !== undefined ? { project: row.project } : {}),
          reason: "portfolio-closed",
          state: "deferred",
        }
      : row;
    const list = byGroupKey.get(groupKey) ?? [];
    list.push(safeRow);
    byGroupKey.set(groupKey, list);
  };

  for (const classification of plan.classifications) {
    const key = classification.key;
    const label = classification.label;
    const project = classification.project;
    if (classification.outcome !== "refused") {
      const managedName =
        classification.tab.managedName ?? classification.session?.managedName;
      if (managedName !== undefined && liveManagedNames?.has(managedName) === true) {
        continue;
      }
    }
    if (classification.outcome === "selected") {
      if (classification.tab.remoteId !== undefined || classification.tab.attachLive === true) {
        continue;
      }
      const targetKey =
        classification.groupKey && !classification.groupKey.startsWith("view:shared:")
          ? classification.groupKey
          : groupKeyOfProject(classification.project);
      const decision = decisionByTab.get(classification.tab);
      if (
        decision?.kind === "attach" &&
        hostView.tmux.known === false &&
        classification.tab.hostKind !== "local-native"
      ) {
        push(targetKey, {
          key, label, project, reason: "unknown-view", state: "ended",
        });
        continue;
      }
      if (decision?.kind !== "launch") {
        if (
          decision?.kind === "refuse" &&
          (decision.reason === "native-host-unknown" || decision.reason === "attach-live-gone")
        ) {
          push(targetKey, { key, label, project, reason: "unknown-view", state: "ended" });
        } else if (decision?.kind === "refuse" && decision.reason === "ambiguous-owner") {
          push(targetKey, { key, label, project, reason: "dual-host", state: "ended" });
        } else if (decision?.kind === "refuse" && decision.reason === "ambiguous-slug") {
          push(targetKey, { key, label, project, reason: "dual-host", state: "ended" });
        }
        continue;
      }
      const session = classification.session;
      if (!session?.tool || !resumeArgvVerified(session.tool)) {
        push(targetKey, {
          key, label, project, reason: "resume-argv-unverified", state: "ended",
        });
        continue;
      }
      const relaunch = relaunchTokens(classification.tab);
      if (!relaunch) {
        push(targetKey, {
          key, label, project, reason: "unresolved-conversation", state: "ended",
        });
        continue;
      }
      push(targetKey, {
        key, label, project, reason: "launch", state: "queued", relaunch,
      });
      continue;
    }
    if (
      classification.outcome === "explicit-overflow" ||
      classification.outcome === "shared-overflow"
    ) {
      const targetKey =
        classification.outcome === "explicit-overflow"
          ? (classification.groupKey ??
            groupKeyByTitle.get(classification.groupTitle) ??
            groupKeyOfProject(classification.project))
          : groupKeyOfProject(classification.project);
      const session = classification.session;
      const overflowDecision = decideLayoutTab(classification.tab, hostView, launchOpts);
      if (
        overflowDecision.kind === "attach" &&
        hostView.tmux.known === false &&
        classification.tab.hostKind !== "local-native"
      ) {
        push(targetKey, {
          key, label, project, reason: "unknown-view", state: "ended",
        });
        continue;
      }
      let relaunch: RightPanelRestorableRow["relaunch"];
      if (
        overflowDecision.kind === "launch" &&
        session?.tool &&
        resumeArgvVerified(session.tool)
      ) {
        relaunch = relaunchTokens(classification.tab) ?? undefined;
      }
      push(targetKey, {
        key, label, project, reason: "launch-cap",
        state: relaunch !== undefined ? "deferred" : "ended",
        ...(relaunch !== undefined ? { relaunch } : {}),
      });
      continue;
    }
    const reason = ((): string | undefined => {
      switch (classification.reason) {
        case "unresolved-conversation":
          return "unresolved-conversation";
        case "stopped-by-owner":
          return "stopped-by-owner";
        case "dual-host-ambiguous":
          return "dual-host";
        case "host-unknown":
          return "unknown-view";
        case "unclassified-scan":
        case "per-project-scan-cap":
          return classification.reason;
        default:
          return undefined;
      }
    })();
    if (classification.reason === "portfolio-closed") {
      const targetKey =
        classification.groupKey ??
        (typeof classification.detail === "string" && classification.detail.length > 0
          ? groupKeyByTitle.get(classification.detail)
          : undefined) ??
        groupKeyOfProject(classification.project);
      push(targetKey, {
        key,
        label,
        project,
        reason: "portfolio-closed",
        state: "deferred",
      });
      continue;
    }
    if (reason === undefined) continue;
    let stopOutcome: "effect.unknown" | undefined;
    if (reason === "stopped-by-owner" && registryEntries !== undefined) {
      const convId = classification.session?.sid;
      const registryId = classification.session?.registryId;
      const stopMatch = isConversationStoppedByOwner(
        registryEntries,
        {
          ...(convId !== undefined ? { convId } : {}),
          ...(registryId !== undefined ? { id: registryId } : {}),
          ...(classification.session?.managedName !== undefined
            ? { managedName: classification.session.managedName }
            : {}),
        },
        { currentBootId },
      );
      if (stopMatch.stopIntentState === "effect.unknown") stopOutcome = "effect.unknown";
    }
    push(groupKeyOfProject(classification.project), {
      key,
      label,
      project,
      reason,
      state: "ended",
      ...(stopOutcome !== undefined ? { stopOutcome } : {}),
    });
  }
  return byGroupKey;
}

/** Test seam (same pattern as `readPresenceWorkRecordsForTest`): pins the
 * classification→row table for plan shapes no current registry or scan
 * input can produce — notably a selected session whose tool has no
 * verified resume argv, which must stay listed with its motif and
 * never carry a relaunch gesture. */
export const stationRestorableFromPlanForTest = stationRestorableFromPlan;

type TrackBatchEntry = {
  source: TrackProjectSource;
  decisionsResult: TrackJournalDecisionsResult;
  itemsResult: TrackJournalItemsResult;
};

async function readTrackProjectBatch(
  trackCache: TrackJournalCache,
  sources: readonly TrackProjectSource[],
): Promise<TrackBatchEntry[]> {
  return Promise.all(
    sources.map(async (src) => {
      const decisionsResult = await trackCache.readDecisions(src);
      const itemsResult =
        typeof (trackCache as Partial<TrackJournalCache>).readTrackingItems === "function"
          ? await trackCache.readTrackingItems(src)
          : ({ items: [], degraded: false } satisfies TrackJournalItemsResult);
      return {
        source: src,
        decisionsResult,
        itemsResult,
      };
    }),
  );
}

type AttributableActorCandidate = {
  readonly id: string;
  readonly label: string;
  readonly project: string;
  readonly instances: readonly string[];
};

function projectAttributedTrackOutputs(args: {
  trackResults: readonly TrackBatchEntry[];
  candidates: readonly AttributableActorCandidate[];
  extraQuestions?: readonly RightPanelDecision[];
}): {
  decisions: RightPanelDecision[];
  decisionsDegraded: RightPanelProjectDecisionsDegraded[];
  trackItems: RightPanelTrackItem[];
  trackDegraded: RightPanelProjectDecisionsDegraded[];
  ownerGateSessions: Set<string>;
  pendingDecisionSessions: Set<string>;
  hasDegraded: boolean;
} {
  const { trackResults, candidates, extraQuestions = [] } = args;
  const allAttributions: TrackDecisionWithAttribution[] = [];
  const decisionsDegraded: RightPanelProjectDecisionsDegraded[] = [];
  const trackItems: RightPanelTrackItem[] = [];
  const trackDegraded: RightPanelProjectDecisionsDegraded[] = [];
  let hasDegraded = false;

  for (const { source, decisionsResult, itemsResult } of trackResults) {
    if (decisionsResult.degraded) {
      hasDegraded = true;
      decisionsDegraded.push({
        project: source.project,
        trackDir: source.trackDir,
        reason: decisionsResult.reason ?? "unreadable",
      });
    }
    allAttributions.push(...decisionsResult.attributions);

    if (itemsResult.degraded) {
      hasDegraded = true;
      trackDegraded.push({
        project: source.project,
        trackDir: source.trackDir,
        reason: itemsResult.reason ?? "unreadable",
      });
    }
    for (const item of itemsResult.items) {
      let resolvedSessionId = item.sessionId;
      const itemActors = item.actorIds ?? (item.accountable ? [item.accountable] : []);
      if (!resolvedSessionId && itemActors.length > 0) {
        const actorSet = new Set(itemActors);
        const matches = candidates.filter(
          (c) => actorSet.has(c.id) || c.instances.some((inst) => actorSet.has(inst)),
        );
        if (matches.length === 1) resolvedSessionId = matches[0]!.id;
      }
      trackItems.push(
        resolvedSessionId ? { ...item, sessionId: resolvedSessionId } : item,
      );
    }
  }

  const ownerGateSessions = new Set<string>();
  const pendingDecisionSessions = new Set<string>();
  const decisions: RightPanelDecision[] = [];

  for (const attr of allAttributions) {
    let resolvedSessionId = attr.decision.sessionId;
    if (!resolvedSessionId && attr.decision.isOwnerGate) {
      const named = extractOwnerGateSession(attr.decision.title);
      if (named) {
        const matches = candidates.filter(
          (c) => c.id === named || c.label === named || c.instances.includes(named),
        );
        if (matches.length === 1) resolvedSessionId = matches[0]!.id;
      }
    }
    if (!resolvedSessionId && attr.actorIds.length > 0) {
      const actorSet = new Set(attr.actorIds);
      const matches = candidates.filter(
        (c) =>
          actorSet.has(c.id) ||
          c.instances.some((inst) => actorSet.has(inst)),
      );
      if (matches.length === 1) resolvedSessionId = matches[0]!.id;
    }
    if (!resolvedSessionId && attr.workspace) {
      const matches = candidates.filter((c) => c.project === attr.workspace);
      if (matches.length === 1) resolvedSessionId = matches[0]!.id;
    }
    const finalDecision: RightPanelDecision = resolvedSessionId
      ? { ...attr.decision, sessionId: resolvedSessionId }
      : attr.decision;
    decisions.push(finalDecision);
    if (resolvedSessionId && finalDecision.outcome !== "deferred") {
      if (finalDecision.isOwnerGate) ownerGateSessions.add(resolvedSessionId);
      else pendingDecisionSessions.add(resolvedSessionId);
    }
  }

  for (const q of extraQuestions) {
    decisions.push(q);
  }

  return {
    decisions,
    decisionsDegraded,
    trackItems,
    trackDegraded,
    ownerGateSessions,
    pendingDecisionSessions,
    hasDegraded,
  };
}

/**
 * Build the live right-panel snapshot in-process without calling `restore()` or
 * `spawnSync`. Never throws out of attach: unreadable sources degrade cleanly.
 */
let managedTmuxPaneCache: { at: number; pids: ReadonlySet<number> } | undefined;

/**
 * Pane pids of the h2a tmux sessions (`h2a-*`, `remote-*`, `rc-*`): the
 * roots of the CLIs h2a launched on the tmux host. The registry keeps no pid
 * for a `local-tmux` row, so without these roots such a CLI would be listed
 * a second time as unmanaged. Probed only when the registry names a tmux
 * session; the default probe is cached 5 s (one `tmux list-panes`).
 */
export async function collectManagedTmuxPanePids(args: {
  registryEntries: readonly RegistryEntry[];
  env: NodeJS.ProcessEnv;
  nowMs: number;
  listPanes?: () => Promise<TmuxPaneProbeResult>;
}): Promise<ReadonlySet<number>> {
  if (!args.registryEntries.some((e) => e.kind === "local-tmux")) return new Set();
  if (args.listPanes === undefined && managedTmuxPaneCache !== undefined && args.nowMs - managedTmuxPaneCache.at < 5_000) {
    return managedTmuxPaneCache.pids;
  }
  let result: TmuxPaneProbeResult;
  try {
    result = await (args.listPanes ?? (() => defaultListTmuxPanes(args.env)))();
  } catch {
    return new Set();
  }
  const pids = new Set<number>();
  if (result.known) {
    for (const pane of result.panes) {
      if (pane.panePid !== undefined && pane.panePid > 1) pids.add(pane.panePid);
    }
  }
  if (args.listPanes === undefined) managedTmuxPaneCache = { at: args.nowMs, pids };
  return pids;
}

/**
 * Read-only, neutral rows for the agent CLIs running outside h2a.
 * A process below an h2a session (native PTY
 * leader, h2a tmux pane, or registry pid) is managed and skipped.
 */
export function resolveUnmanagedRows(args: {
  srcRoot: string;
  configuredProjects: ReadonlySet<string>;
  registryEntries: readonly RegistryEntry[];
  nativeInventory: NativeInventory<NativeInventoryClient>;
  nowMs: number;
  home?: string;
  env?: NodeJS.ProcessEnv;
  presence?: readonly PresenceWorkRecord[];
  listClaudeSessions?: ActiveWriterProbes["listClaudeSessions"];
  probe?: UnmanagedSessionProbe;
  managedTmuxPanePids?: ReadonlySet<number>;
  roleByConvId?: ReadonlyMap<string, string>;
  profileByConvId?: ReadonlyMap<string, string>;
}): Array<{ row: RightPanelSession; project: string; convId?: string }> {
  const managedRootPids = new Set<number>(args.managedTmuxPanePids ?? []);
  for (const s of args.nativeInventory.sessions) {
    if (Number.isSafeInteger(s.pid) && s.pid > 1) managedRootPids.add(s.pid);
  }
  for (const e of args.registryEntries) {
    const pid = e.pid;
    if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1) managedRootPids.add(pid);
  }
  const compute = () =>
    scanUnmanagedLiveSessions({
      managedRootPids,
      ...(args.probe !== undefined ? { probe: args.probe } : {}),
      excludePids: new Set([process.pid]),
    });
  const scan =
    args.probe !== undefined
      ? compute()
      : sharedUnmanagedScanCache.get(
          args.nowMs,
          [...managedRootPids].sort((a, b) => a - b).join(","),
          compute,
        );
  const rows: Array<{ row: RightPanelSession; project: string; convId?: string }> = [];
  const claudeSessions = args.home && scan.sessions.some((s) => s.tool === "claude" && s.startedAt !== undefined)
    ? (args.listClaudeSessions ?? defaultListClaudeSessions)(args.home, args.env ?? process.env)
    : [];
  const worktrees = new Map<string, string | undefined>();
  for (const s of scan.sessions) {
    const project = (s.cwd && projectForCwdInLayout(args.srcRoot, s.cwd, args.configuredProjects)) || "";
    if (s.cwd && !worktrees.has(s.cwd)) worktrees.set(s.cwd, worktreeLabel(s.cwd, args.srcRoot));
    const worktree = s.cwd ? worktrees.get(s.cwd) : undefined;
    const title = args.presence?.find((rec) =>
      rec.pid === s.pid && rec.startedAt !== undefined &&
      s.startedAt !== undefined && rec.startedAt >= s.startedAt)?.name;
    const claude = s.tool === "claude" && s.cwd && s.startedAt !== undefined
      ? claudeSessions.find((rec) => rec.pid === s.pid && rec.cwd === s.cwd &&
          rec.startedAt !== undefined && Math.abs(rec.startedAt - s.startedAt!) < 60_000 &&
          /^[0-9a-f-]{36}$/i.test(rec.sessionId))
      : undefined;
    const convId = claude?.sessionId ?? s.resumeSessionId;
    const customTitle = convId && args.home && s.cwd
      ? readConversationCustomTitle(args.home, s.cwd, convId)
      : undefined;
    const role = convId ? args.roleByConvId?.get(convId) : undefined;
    const profile = convId ? args.profileByConvId?.get(convId) : undefined;
    const mission = missionText(customTitle) || missionText(title);
    const age = sessionAge(s.startedAt, args.nowMs);
    const lane = laneName(s.id, undefined, project);
    rows.push({
      project,
      ...(convId !== undefined ? { convId } : {}),
      row: {
        id: s.id,
        ...(convId !== undefined ? { convId } : {}),
        label: lane.text,
        ...(lane.fallback ? { laneFallback: lane.text } : {}),
        status: "idle",
        ...activityTime(s.startedAt),
        project,
        workspace: conductorWorkspace(role, args.srcRoot, s.cwd) ?? formatWorkspaceRepoName(project),
        ...(role !== undefined ? { role } : {}),
        ...(profile !== undefined ? { profile } : {}),
        tool: s.tool,
        identityDetails: [...identityDetails(s.tool, s.model, age, mission ? worktree : undefined),
          ...(mission ? [{ id: "mission", text: mission, whenSelected: true }] : [])],
        unmanaged: true,
        unmanagedProcess: s,
        displayedHere: false,
        controlledElsewhere: false,
      },
    });
  }
  return rows;
}

function registeredConversation(entry: RegistryEntry | undefined): TranscriptTarget | null {
  return entry?.convId ? { tool: entry.tool, cwd: entry.cwd, conversationId: entry.convId } : null;
}

function activityTime(at: number | undefined): { lastActivityAt?: number } {
  return at !== undefined && at > 0 && Number.isFinite(at) ? { lastActivityAt: at } : {};
}

function projectChildrenWithActivity(args: Parameters<typeof projectChildrenForConductor>[0]) {
  const projected = projectChildrenForConductor(args);
  return {
    ...projected,
    children: projected.children.map((child) => {
      const binding = child.nativeBinding;
      if (binding === undefined) return child;
      const session = args.nativeInventory.sessions.find((s) =>
        s.id === binding.sessionId && s.socketPath === binding.socketPath &&
        s.generation === binding.generation && s.incarnation === binding.incarnation);
      return { ...child, ...activityTime(session?.startedAt) };
    }),
  };
}

/** Exported for tests: the Claude subagent rows of one parent conversation. */
export function localClaudeChildren(
  tool: string | undefined, cwd: string | undefined, convId: string | undefined,
  process: RightPanelSession["unmanagedProcess"], options: TranscriptEnvironment, nowMs: number,
): RightPanelDelegatedChild[] {
  if (tool !== "claude" || !cwd) return [];
  const evidence = claudeSubagentEvidence(cwd, convId, process, options);
  const fold = foldAndAge(evidence, nowMs);
  const row = ({ target, lastProgressAt }: ClaudeSubagentEvidence, folded: boolean): RightPanelDelegatedChild => {
    const meta = claudeSubagentMeta(target, options);
    const name = { description: missionText(meta.description)?.slice(0, 80), agentType: missionText(meta.agentType)?.slice(0, 40) };
    return {
      id: `claude-subagent:${target.parentConversationId}:${target.conversationId}`,
      label: subagentDisplayName(name, target.conversationId),
      tool: "claude", state: subagentLifecycle({ lastProgressAt }, nowMs).lifecycle === "live" ? "registered" : "done",
      ...activityTime(lastProgressAt),
      origin: "claude-subagent", transcriptTarget: target, ...(folded ? { folded: true } : {}),
    };
  };
  const rows = fold.shown.map((child) => row(child, false));
  if (fold.latestClosedAt === undefined) return rows;
  // One counter stands for every closed child: only the young ones stay listed behind it,
  // and a counter with nothing behind it is a plain line, not a fold.
  const hasFoldedRows = fold.folded.length > 0;
  return [...rows, {
    id: `claude-subagent-fold:${evidence[0]?.target.parentConversationId}`,
    label: hasFoldedRows ? foldCounterLabel(fold.closed, fold.latestClosedAt, nowMs) : `${fold.closed} closed`,
    tool: "claude", state: "done", origin: "claude-subagent", fold: hasFoldedRows,
  }, ...fold.folded.map((child) => row(child, true))];
}

/** The bottom bar names the children of the default view: neither the fold counter nor the rows behind it. */
const inDefaultView = (child: RightPanelDelegatedChild): boolean => child.fold !== true && child.folded !== true;

function missionText(value: string | undefined): string | undefined {
  return value?.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 160) || undefined;
}

type LaneName = Readonly<{ text: string; fallback: boolean }>;

/**
 * A lane name and whether it is the raw-hash FALLBACK. Nothing named the lane, so
 * the hash stands in — and the same hash can name another lane, so the snapshot
 * marks it and the renderer substitutes the identifier it allocated.
 */
function laneName(id: string, entry?: RegistryEntry, project?: string): LaneName {
  const named = missionText(entry?.label) || missionText(formatWorkspaceRepoName(project ?? ""));
  return named ? { text: named, fallback: false } : { text: paneLaneIdentifier(id), fallback: true };
}

function conductorWorkspace(role: string | undefined, srcRoot: string, cwd: string | undefined): string | undefined {
  return role === "conductor" ? workspaceScopeForCwd(srcRoot, cwd) : undefined;
}

function workspaceScopeForCwd(srcRoot: string, cwd: string | undefined): string | undefined {
  // Active projects are under the pane's src root. Keep the full working
  // scope available for selecting a conductor within the project.
  const scope = cwd === undefined ? undefined : projectForCwd(srcRoot, cwd);
  return scope === undefined ? undefined : formatWorkspaceRepoName(scope);
}

/** Read HEAD from the checkout itself, including the private gitdir of a linked worktree. */
function worktreeLabel(cwd: string, srcRoot: string): string | undefined {
  const absolute = resolve(cwd);
  const fallback = missionText(basename(absolute));
  const boundary = journalBoundaryFor(absolute, srcRoot) ?? parse(absolute).root;
  for (let dir = absolute; dir !== boundary; dir = dirname(dir)) {
    const marker = join(dir, ".git");
    try {
      const stat = statSync(marker);
      const gitDir = stat.isDirectory() ? marker : stat.isFile()
        ? /^gitdir:\s*(.+)$/m.exec(readBoundedUtf8(marker, 4096) ?? "")?.[1]
        : undefined;
      const headPath = gitDir ? join(resolve(dir, gitDir.trim()), "HEAD") : undefined;
      const head = headPath && statSync(headPath).isFile() ? readBoundedUtf8(headPath, 4096) : undefined;
      const branch = /^ref: refs\/heads\/(.+)$/m.exec(head ?? "")?.[1];
      return [missionText(basename(dir)), missionText(branch)].filter(Boolean).join(" · ") || fallback;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return fallback;
    }
  }
  return fallback;
}

function sessionAge(startedAt: number | undefined, nowMs: number): string | undefined {
  if (startedAt === undefined || !Number.isFinite(startedAt) || startedAt > nowMs) return undefined;
  const minutes = Math.floor((nowMs - startedAt) / 60_000);
  if (minutes < 1) return "< 1 min";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / 1440)} j`;
}

function identityDetails(tool: string, model?: string, age?: string, worktree?: string):
  NonNullable<RightPanelSession["identityDetails"]> {
  return [
    { id: "identity", text: [tool, missionText(model), age].filter(Boolean).join(" · "), whenSelected: true },
    ...(worktree ? [{ id: "worktree", text: worktree, whenSelected: true }] : []),
  ];
}

/**
 * The configured project a cwd belongs to: the longest configured project
 * whose directory under `<home>/src` contains `cwd` (a session launched in a
 * sub-directory or a worktree of a configured project belongs to it), else the
 * plain `<home>/src`-relative project path, else undefined (outside src).
 */
export function projectForCwdInLayout(
  srcRoot: string,
  cwd: string,
  configuredProjects: ReadonlySet<string>,
): string | undefined {
  const relative = projectForCwd(srcRoot, cwd.replace(/\/+$/, ""));
  if (relative === undefined) return undefined;
  let best: string | undefined;
  for (const project of configuredProjects) {
    if (relative === project || relative.startsWith(`${project}/`)) {
      if (best === undefined || project.length > best.length) best = project;
    }
  }
  return best ?? relative;
}

/**
 * The live managed session a registry row names, when the pane lists it as a
 * top-level row of its workspace: a local tmux/native session, human or
 * background, that is neither a delegated job nor a worker linked to a
 * delegator (those are drawn under their conductor), whose cwd lies under
 * `<home>/src` and whose PTY or tmux session is running NOW. No conversation
 * id, no attachment and no pin are required: a fresh
 * `h2a run <cli> <ws> --no-attach` (with or without `--background`) still at
 * the CLI trust dialog qualifies. Pure over the inventories already collected.
 */
export function resolveUnpinnedLiveSession(args: {
  entry: RegistryEntry;
  srcRoot: string;
  configuredProjects?: ReadonlySet<string>;
  nativeInventory: NativeInventory<NativeInventoryClient>;
  tmuxView: HostViewSnapshot["tmux"];
  /** Boot id already read by the caller (absent: read for this row). */
  currentBootId?: string | undefined;
}): { id: string; project: string; controlled: boolean; startedAt?: number | undefined } | undefined {
  const { entry } = args;
  if (!isManagedLocalKind(entry.kind)) return undefined;
  if (
    entry.delegationOrigin !== undefined ||
    entry.delegatorInstance !== undefined ||
    entry.delegatorTmuxSession !== undefined ||
    entry.parent !== undefined ||
    entry.role === "job" || entry.endedAt !== undefined ||
    isEntryStoppedByOwner(entry, { currentBootId: args.currentBootId })
  ) {
    return undefined;
  }
  const project = projectForCwdInLayout(args.srcRoot, entry.cwd, args.configuredProjects ?? new Set());
  if (project === undefined) return undefined;
  const id =
    entry.tmuxSession ??
    (entry.id.startsWith("h2a-") ? entry.id : localSessionName(entry.id));
  if (entry.kind === "local-native") {
    const owner = resolveNativeOwner(id, args.nativeInventory);
    if (owner.state !== "found" || owner.session.status !== "running") return undefined;
    return { id, project, controlled: owner.session.controlled === true, startedAt: owner.session.startedAt };
  }
  if (!args.tmuxView.known || !args.tmuxView.sessions.some((s) => s.name === id)) {
    return undefined;
  }
  return { id, project, controlled: false };
}

function stoppedEntryBetter(a: RegistryEntry, b: RegistryEntry): boolean {
  const r = (e: RegistryEntry): number => (ownerStoppedRestartIdentity(e).state === "verified" ? 4 : 0) +
    (e.stopIntent?.nativeStop ? 2 : 0) + (e.kind === "local-native" && e.source === "run" ? 1 : 0);
  const rev = (e: RegistryEntry): number => e.stopIntent?.revision ?? e.restorePolicyRevision ?? 0;
  const ms = (e: RegistryEntry): number => Date.parse(e.lastSeenAt ?? e.enrolledAt ?? "") || 0;
  return (r(a) - r(b) || rev(a) - rev(b) || ms(a) - ms(b)) >= 0;
}
const exactConv = (e: RegistryEntry) => [e.convId, e.stopIntent?.convId].find((c) => isExactConversationId(c, e.label));
function ownerRestartDesc(e: RegistryEntry, elsewhere = false): RightPanelOwnerRestartDescriptor {
  const convId = exactConv(e);
  const rev = e.stopIntent?.revision ?? e.restorePolicyRevision;
  const base = { id: e.id, ...(e.tmuxSession ? { managedName: e.tmuxSession } : {}), ...(convId ? { convId } : {}),
    ...(e.stopIntent?.opId ? { opId: e.stopIntent.opId } : {}), ...(rev !== undefined ? { revision: rev } : {}) };
  if (elsewhere) return { ...base, state: "unavailable", reason: "active-elsewhere" };
  const id = ownerStoppedRestartIdentity(e);
  if (id.state === "verified") return { ...base, convId: id.convId, state: "ready" };
  if (id.state !== "stop-unconfirmed") return { ...base, state: "unavailable", reason: id.state };
  return e.stopIntent?.state === "pending" ? { ...base, state: "stop-pending" } : e.stopIntent?.state ===
    "effect.unknown" ? { ...base, state: "stop-unknown" } : { ...base, state: "unavailable", reason: id.state };
}
function pinOwnerRestart(entries: readonly RegistryEntry[], convId: string, id: string, managedName: string,
  bootId: string | undefined, elsewhere: boolean): { ownerRestart?: RightPanelOwnerRestartDescriptor } {
  const convs = (e: RegistryEntry) => [e.convId, e.stopIntent?.convId, e.stopIntent?.nativeStop?.verifiedConvId];
  const best = entries.filter((e) => isEntryStoppedByOwner(e, { currentBootId: bootId }) && exactConv(e) === convId &&
    !convs(e).some((c) => isExactConversationId(c, e.label) && c !== convId))
    .reduce<RegistryEntry | undefined>((a, b) => (!a || stoppedEntryBetter(b, a) ? b : a), undefined);
  return { ownerRestart: best ? ownerRestartDesc(best, elsewhere) : { id, ...(managedName ? { managedName } : {}),
    convId, state: "unavailable", reason: elsewhere ? "active-elsewhere" : "conversation-unverified" } };
}
function collectUnpinnedStopped(entries: readonly RegistryEntry[], srcRoot: string, configured: ReadonlySet<string>,
  seenIds: ReadonlySet<string>, liveConvIds: ReadonlySet<string>, groups: ReadonlyArray<{ group: LayoutGroup }>,
  roles: ReturnType<typeof resolveRoleMaps>, currentBootId: string | undefined,
  extByConvId?: ReadonlyMap<string, ExternalActiveWriter>): Array<PanelLiveSession & RightPanelSession> {
  const pins = groups.flatMap(({ group }) => group.pinned ?? []);
  const pinConvs = new Set(pins.map((p) => p.convId));
  const pinNames = new Set(pins.map((p) => localSessionName(slugify(safePinnedRunSlug(p.label)))));
  const byKey = new Map<string, { name: string; convId: string | undefined; project: string; entry: RegistryEntry }>();
  for (const e of entries) {
    if (!isManagedLocalKind(e.kind) || e.role === "job" || e.sessionClass === "background" ||
      (e.delegationOrigin ?? e.delegatorInstance ?? e.delegatorTmuxSession ?? e.parent) !== undefined) continue;
    if (!isEntryStoppedByOwner(e, { currentBootId }) || (e.endedAt !== undefined && !e.stopIntent)) continue;
    const project = projectForCwdInLayout(srcRoot, e.cwd, configured);
    const name = e.tmuxSession ?? (e.id.startsWith("h2a-") ? e.id : localSessionName(e.id));
    const convId = exactConv(e);
    if (!project || (convId ? pinConvs.has(convId) || liveConvIds.has(convId)
      : seenIds.has(name) || pinNames.has(name))) continue;
    const key = convId ? `c:${convId}` : name;
    const prev = byKey.get(key);
    if (!prev || stoppedEntryBetter(e, prev.entry)) byKey.set(key, { name, convId, project, entry: e });
  }
  const dup = new Set([...byKey.values()].map((v) => v.name).filter((n, i, a) => a.indexOf(n) !== i));
  return [...byKey.values()].map(({ name, convId, project, entry: e }) => {
    const liveClash = seenIds.has(name);
    const id = liveClash || dup.has(name) ? `stopped:${name}:${convId ?? e.id}` : name;
    const role = (convId ? roles.roleByConvId.get(convId) : undefined) ??
      (!liveClash ? roles.roleBySessionId.get(name) : undefined) ?? normalizeDisplayRole(e.role);
    const scope = e.kind === "local-native" ? workspaceScopeForCwd(srcRoot, e.cwd) : undefined;
    return {
      id, ...(convId ? { convId } : {}), label: e.label ?? name, mission: laneName(name, e, project).text, project,
      workspace: conductorWorkspace(role, srcRoot, e.cwd) ?? formatWorkspaceRepoName(project), cwd: e.cwd, tool: e.tool,
      ...(scope ? { scope } : {}), ...(role ? { role } : {}), ...sessionProfile(roles, liveClash ? id : name, convId),
      mtimeMs: Number.isFinite(Date.parse(e.lastSeenAt)) ? Date.parse(e.lastSeenAt) : 0, status: "paused",
      displayedHere: false, controlledElsewhere: false, stoppedByOwner: true, compatGuard: false,
      draftCapability: "refused-no-capability", draftRecovery: "none",
      ...(e.stopIntent?.state ? { stopOutcome: e.stopIntent.state } : {}),
      ownerRestart: ownerRestartDesc(e, liveClash || (convId !== undefined && extByConvId?.has(convId))),
    };
  });
}

export async function buildLiveRightPanelSnapshot(
  opts: BuildLiveRightPanelSnapshotOptions,
): Promise<RightPanelSnapshot> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const nowMs = opts.nowMs ?? Date.now();
  // The epoch THIS panel runs in, read once: every row written by an earlier
  // boot (presence files, registry rows, restore-plan stop stamps) describes a
  // process that ended at the reboot and must read as closed/interrupted, never
  // as live and never as a manual stop the owner never asked for.
  const currentBootId = readBootId();
  const currentBootTimeMs = readBootTimeMs();
  let degraded = false;

  let paneReceipts: ReturnType<typeof readPaneReceipts> = [];
  let config: RemoteCliConfig | undefined = opts.config;
  if (config === undefined) {
    try {
      const path = resolveConfigPath(opts.home ? { ...env, HOME: opts.home } : env);
      config = readRemoteConfig(path);
      try { paneReceipts = readPaneReceipts(path); } catch { degraded = true; }
    } catch {
      config = undefined;
      degraded = true;
    }
  }
  const rawLayoutCfg = resolvePanelLayout(config);
  const layoutCfg: LayoutConfig = {
    ...rawLayoutCfg,
    groups: sortLayoutGroups(rawLayoutCfg.groups),
  };

  const registryRead = loadRegistryCached(opts.registryPath);
  if (registryRead.state === "unknown") {
    degraded = true;
  }
  const registryEntries = registryRead.state === "ok" ? registryRead.entries : [];
  const registryUnreadable = registryRead.state === "ok" ? registryRead.unreadable : [];
  const partition = resolveLocalSnapshotPartition({
    env,
    ...(opts.partition !== undefined ? { partition: opts.partition } : {}),
    layoutCfg,
    registryEntries,
  });

  let nativeInventory: NativeInventory<NativeInventoryClient>;
  try {
    nativeInventory = await (opts.collectNative ?? collectDefaultNativeInventory)();
  } catch {
    nativeInventory = { complete: false, sessions: [], hosts: [] };
    degraded = true;
  }

  let tmuxView: HostViewSnapshot["tmux"] = { known: true, sessions: [] };
  if (opts.listTmux) {
    try {
      tmuxView = await opts.listTmux();
    } catch {
      tmuxView = { known: false, reason: "tmux read failed" };
      degraded = true;
    }
  }

  try {
    if (!nativeInventory.complete) degraded = true;
    // inc5-6: CLI questions read from the current screen of each live session.
    const cliQuestionDecisions = readCliQuestionDecisions({
      watcher: opts.cliQuestions,
      inventory: nativeInventory,
      registryEntries,
    });

    if (opts.consultationMode === true) {
      const localIndexedGroups: Array<{ group: LayoutGroup; key: string; index: number }> = [];
      for (let i = 0; i < layoutCfg.groups.length; i += 1) {
        const g = layoutCfg.groups[i]!;
        if (!g.remote) {
          localIndexedGroups.push({ group: g, key: layoutGroupKey(g, i), index: i });
        }
      }
      if (localIndexedGroups.length > 0) {
        const srcRootConsult = join(home, "src");
        const pinnedConvIds = new Set<string>();
        for (const { group: g } of localIndexedGroups) {
          for (const pin of g.pinned ?? []) {
            pinnedConvIds.add(pin.convId);
          }
        }
        const stoppedConsultConvIds = new Set([...pinnedConvIds, ...registryEntries.flatMap((e) =>
          isEntryStoppedByOwner(e, { currentBootId }) && isExactConversationId(e.convId, e.label) ? [e.convId] : [])]);
        const h2aRootConsult = resolvePanelH2aRoot(home, opts.h2aRoot ?? env.H2A_ROOT);
        const consultPresence = await readPresenceWorkRecords(h2aRootConsult, nowMs, env, opts.signal, currentBootId, currentBootTimeMs);
        const withSeats = projectConductorSeats(h2aRootConsult, srcRootConsult, consultPresence.records, nativeInventory,
          new Map(registryEntries.flatMap((entry) => entry.cwd
            ? [[entry.tmuxSession ?? (entry.id.startsWith("h2a-") ? entry.id : localSessionName(entry.id)), entry.cwd] as const]
            : [])), opts);
        if (consultPresence.degraded) degraded = true;
        const consultRoles = resolveRoleMaps({
          h2aRoot: h2aRootConsult,
          registryEntries,
          presenceRecords: consultPresence.records,
          groups: layoutCfg.groups,
        });
        const consultPresenceBySession = consultRoles.instancesBySessionId;
        const consultCandidates: AttributableActorCandidate[] = [];
        const liveByConvId = new Map<string, RightPanelSession>();
        for (const entry of registryEntries) {
          if (!entry.convId || entry.endedAt !== undefined || isEntryStoppedByOwner(entry, { currentBootId })) continue;
          const managedName =
            entry.tmuxSession ??
            (entry.id.startsWith("h2a-") ? entry.id : localSessionName(entry.id));
          const owner = resolveNativeOwner(managedName, nativeInventory);
          if (owner.state !== "found" || owner.session.status !== "running") continue;
          const proj =
            entry.cwd !== undefined
              ? (projectForCwd(srcRootConsult, entry.cwd) ?? formatWorkspaceRepoName(entry.cwd))
              : undefined;
          const role =
            consultRoles.roleByConvId.get(entry.convId) ??
            consultRoles.roleBySessionId.get(managedName) ??
            normalizeDisplayRole(entry.role);
          const lane = laneName(managedName, entry, proj);
          const sess: RightPanelSession = {
            id: managedName,
            label: entry.label ?? managedName,
            mission: lane.text,
            ...(lane.fallback ? { laneFallback: lane.text } : {}),
            status: "running",
            ...activityTime(owner.session.startedAt),
            ...(proj !== undefined ? { project: proj, workspace: conductorWorkspace(role, srcRootConsult, entry.cwd) ?? formatWorkspaceRepoName(proj) } : {}),
            scope: workspaceScopeForCwd(srcRootConsult, entry.cwd),
            ...(role !== undefined ? { role } : {}),
            ...sessionProfile(consultRoles, managedName, entry.convId),
            displayedHere: managedName === opts.currentSessionId,
            controlledElsewhere:
              owner.session.controlled === true && managedName !== opts.currentSessionId,
            tool: entry.tool,
          };
          liveByConvId.set(entry.convId, sess);
          consultCandidates.push({
            id: managedName,
            label: sess.label,
            project: proj ?? "",
            instances: consultPresenceBySession.get(managedName) ?? [],
          });
        }

        const writers = await collectActiveWriters({
          home,
          env,
          registryRead,
          nativeInventory,
          convIds: stoppedConsultConvIds,
          ...(opts.activeWriterProbes !== undefined ? { probes: opts.activeWriterProbes } : {}),
        });
        if (!writers.tmuxKnown) degraded = true;

        for (const [convId, nativeSessionId] of writers.nativeByConvId) {
          if (liveByConvId.has(convId)) continue;
          const nativeState = nativeInventory.sessions.find(
            (s) => s.id === nativeSessionId && s.status === "running",
          );
          if (!nativeState) continue;
          const role =
            consultRoles.roleByConvId.get(convId) ??
            consultRoles.roleBySessionId.get(nativeSessionId);
          const entry = registryEntries.find((e) => e.convId === convId);
          const lane = laneName(nativeSessionId, entry, entry && projectForCwd(srcRootConsult, entry.cwd));
          liveByConvId.set(convId, {
            id: nativeSessionId,
            label: nativeSessionId,
            mission: lane.text,
            ...(lane.fallback ? { laneFallback: lane.text } : {}),
            status: "running",
            ...activityTime(nativeState.startedAt),
            scope: workspaceScopeForCwd(srcRootConsult, entry?.cwd),
            ...(role !== undefined ? { role } : {}),
            ...sessionProfile(consultRoles, nativeSessionId, convId),
            displayedHere: nativeSessionId === opts.currentSessionId,
            controlledElsewhere:
              nativeState.controlled === true && nativeSessionId !== opts.currentSessionId,
            tool: entry?.tool ?? "claude",
          });
          consultCandidates.push({
            id: nativeSessionId,
            label: nativeSessionId,
            project: "",
            instances: consultPresenceBySession.get(nativeSessionId) ?? [],
          });
        }

        const externalByConvId = new Map<string, ExternalActiveWriter>();
        for (const [convId, writer] of writers.externalByConvId) {
          if (!liveByConvId.has(convId)) {
            externalByConvId.set(convId, writer);
          }
        }
        if (!writers.registryKnown) {
          for (const convId of pinnedConvIds) {
            if (!liveByConvId.has(convId) && !externalByConvId.has(convId)) {
              externalByConvId.set(convId, {
                source: "unknown",
                detail: "registre illisible",
              });
            }
          }
        } else if (!writers.tmuxKnown) {
          for (const convId of pinnedConvIds) {
            if (!liveByConvId.has(convId) && !externalByConvId.has(convId)) {
              externalByConvId.set(convId, {
                source: "unknown",
                detail: `tmux indisponible${writers.tmuxReason ? ` (${writers.tmuxReason})` : ""}`,
              });
            }
          }
        } else if (!nativeInventory.complete) {
          for (const convId of pinnedConvIds) {
            if (!liveByConvId.has(convId) && !externalByConvId.has(convId)) {
              externalByConvId.set(convId, {
                source: "unknown",
                detail: "inventaire natif incomplet",
              });
            }
          }
        }

        // Every LIVE session of a portfolio workspace is listed, attached or
        // not, pinned or not, with or without a conversation id yet (a fresh
        // `h2a run <cli> <ws> --name <n> --no-attach` still at the CLI trust
        // dialog has no convId and no pin). The pin pass above only knew the
        // sessions whose convId matched a pin, so such a workspace was drawn
        // empty. Read-only: the registry rows and the inventory already
        // collected, zero launch, zero keystroke.
        const pinnedLiveIds = new Set<string>();
        for (const convId of pinnedConvIds) {
          const live = liveByConvId.get(convId);
          if (live) pinnedLiveIds.add(live.id);
        }
        const consultWorkStatusBySession = new Map<string, string>();
        for (const rec of consultPresence.records) {
          if (!rec.workStatus) continue;
          for (const sid of [rec.nativeSession, rec.tmuxSession]) {
            if (sid && !consultWorkStatusBySession.has(sid)) {
              consultWorkStatusBySession.set(sid, rec.workStatus);
            }
          }
        }
        const unpinnedLive: Array<{
          row: RightPanelSession;
          project: string;
          convId?: string;
          registryId?: string;
        }> = [];
        const unpinnedSeen = new Set<string>(pinnedLiveIds);
        const consultGroupedProjects = new Set<string>(
          localIndexedGroups.flatMap(({ group: g }) => g.projects ?? []),
        );
        for (const entry of registryEntries) {
          const live = resolveUnpinnedLiveSession({
            entry,
            srcRoot: srcRootConsult,
            configuredProjects: consultGroupedProjects,
            nativeInventory,
            tmuxView,
            currentBootId,
          });
          if (!live || unpinnedSeen.has(live.id)) continue;
          unpinnedSeen.add(live.id);
          const role =
            (entry.convId ? consultRoles.roleByConvId.get(entry.convId) : undefined) ??
            consultRoles.roleBySessionId.get(live.id) ??
            normalizeDisplayRole(entry.role);
          const workStatus = consultWorkStatusBySession.get(live.id);
          const status: RightPanelSessionStatus =
            workStatus === "blocked" || workStatus === "out-of-tokens"
              ? "blocked"
              : workStatus === "paused"
                ? "paused"
                : workStatus === "working"
                  ? "running"
                  : consultPresence.degraded
                    ? "unknown"
                    : "idle";
          const lane = laneName(live.id, entry, live.project);
          unpinnedLive.push({
            project: live.project,
            registryId: entry.id,
            ...(entry.convId ? { convId: entry.convId } : {}),
            row: {
            id: live.id,
            ...(entry.convId ? { convId: entry.convId } : {}),
            label: entry.label ?? live.id,
            mission: lane.text,
            ...(lane.fallback ? { laneFallback: lane.text } : {}),
            status,
            project: live.project,
            workspace: conductorWorkspace(role, srcRootConsult, entry.cwd) ?? formatWorkspaceRepoName(live.project),
            scope: entry.kind === "local-native" ? workspaceScopeForCwd(srcRootConsult, entry.cwd) : undefined,
            ...(role !== undefined ? { role } : {}),
            ...sessionProfile(consultRoles, live.id, entry.convId),
            displayedHere: live.id === opts.currentSessionId,
            controlledElsewhere: live.controlled && live.id !== opts.currentSessionId,
            tool: entry.tool,
            ...(entry.kind === "local-tmux" ? { readOnlyConversation: registeredConversation(entry) } : {}),
            mtimeMs: Number.isFinite(Date.parse(entry.lastSeenAt)) ? Date.parse(entry.lastSeenAt) : 0,
            ...activityTime(live.startedAt),
            },
          });
          consultCandidates.push({
            id: live.id,
            label: entry.label ?? live.id,
            project: live.project,
            instances: consultPresenceBySession.get(live.id) ?? [],
          });
        }
        // Agent CLIs running outside h2a (bare tmux, plain terminal): listed
        // by process and cwd, marked unmanaged, never attached nor driven.
        for (const u of resolveUnmanagedRows({
          srcRoot: srcRootConsult,
          configuredProjects: consultGroupedProjects,
          registryEntries,
          nativeInventory,
          nowMs,
          home,
          env,
          presence: consultPresence.records,
          listClaudeSessions: opts.activeWriterProbes?.listClaudeSessions,
          ...(opts.unmanagedProbe !== undefined ? { probe: opts.unmanagedProbe } : {}),
          managedTmuxPanePids: await collectManagedTmuxPanePids({
            registryEntries,
            env,
            nowMs,
            ...(opts.listManagedTmuxPanes !== undefined ? { listPanes: opts.listManagedTmuxPanes } : {}),
          }),
          roleByConvId: consultRoles.roleByConvId,
          profileByConvId: consultRoles.profileByConvId,
        })) {
          if (u.convId !== undefined && pinnedConvIds.has(u.convId)) {
            if (!liveByConvId.has(u.convId) && !externalByConvId.has(u.convId)) {
              liveByConvId.set(u.convId, u.row);
            }
            continue;
          }
          unpinnedLive.push(u);
        }

        // L2 in consultation (`--lazy`) mode: read-only incremental sub-agent
        // projection off the input thread for live conductors (0 launches).
        const consultMcpAttestations = readMcpAttestationsCached(h2aRootConsult);
        const consultSubagentProjection = await readSubagentRegistryProjection(
          h2aRootConsult,
          opts.subagentProjector,
          opts.subagentProjectorOptions,
        );
        const consultRegistryById = new Map<string, RegistryEntry>(
          registryEntries.map((e) => [e.id, e]),
        );
        const consultHasDelegationCandidates = registryEntries.some(
          (e) =>
            (e.sessionClass === "background" || e.role === "job") &&
            e.jobState !== "done" &&
            !(
              e.sessionClass === "background" &&
              e.endedAt !== undefined &&
              e.jobState !== "failed"
            ),
        );
        const consultLiveTmux = tmuxView.known ? tmuxView.sessions : [];
        const consultDelegBySession = new Map<
          string,
          ReturnType<typeof projectChildrenForConductor>
        >();
        for (const convId of pinnedConvIds) {
          const live = liveByConvId.get(convId);
          const registeredParent = registryEntries.find((entry) => entry.convId === convId);
          const parentSessionId = live?.id ?? registeredParent?.tmuxSession;
          if (!parentSessionId) continue;
          const deleg = projectChildrenWithActivity({
              parentSessionId,
              parentConversationId: convId,
              parentInstances: consultPresenceBySession.get(parentSessionId) ?? [],
              parentTool: live?.tool ?? registeredParent?.tool ?? "claude",
              registryEntries,
              registryKnown: registryRead.state === "ok",
              registryById: consultRegistryById,
              nativeInventory,
              liveTmuxSessions: consultLiveTmux,
              mcpAttestations: consultMcpAttestations,
              subagentProjection: consultSubagentProjection,
              hasActiveDelegationCandidates: live !== undefined && consultHasDelegationCandidates,
              roleBySessionId: consultRoles.roleBySessionId,
          });
          deleg.children.push(...localClaudeChildren(live?.tool ?? registeredParent?.tool, live?.unmanagedProcess?.cwd ?? registeredParent?.cwd, convId, live?.unmanagedProcess, { home, env }, nowMs));
          consultDelegBySession.set(convId, deleg);
        }
        // Delegated workers of the unpinned live sessions stay folded under
        // them, exactly as under a pinned conductor (0 launches).
        for (const u of unpinnedLive) {
          const process = u.row.unmanagedProcess;
          const cwd = process?.cwd ?? (u.registryId ? consultRegistryById.get(u.registryId)?.cwd : undefined);
          const children = localClaudeChildren(u.row.tool, cwd, u.convId, process, { home, env }, nowMs);
          const deleg = u.row.unmanaged === true ? { children, degraded: false } : projectChildrenWithActivity({
            parentSessionId: u.row.id,
            ...(u.convId !== undefined ? { parentConversationId: u.convId } : {}),
            parentInstances: consultPresenceBySession.get(u.row.id) ?? [],
            parentTool: u.row.tool ?? "claude",
            registryEntries,
            registryKnown: registryRead.state === "ok",
            registryById: consultRegistryById,
            nativeInventory,
            liveTmuxSessions: consultLiveTmux,
            mcpAttestations: consultMcpAttestations,
            subagentProjection: consultSubagentProjection,
            hasActiveDelegationCandidates: consultHasDelegationCandidates,
            roleBySessionId: consultRoles.roleBySessionId,
          });
          if (u.row.unmanaged !== true) deleg.children.push(...children);
          if (deleg.children.length > 0) {
            u.row = {
              ...u.row,
              delegatedNames: deleg.children.filter(inDefaultView).map((ch) => ch.label),
              delegatedChildren: deleg.children,
            };
          }
          if (deleg.degraded) {
            u.row = {
              ...u.row,
              delegatedDegraded: true,
              ...(deleg.degradedReason !== undefined
                ? { delegatedDegradedReason: deleg.degradedReason }
                : {}),
            };
          }
        }
        // A worker already folded under a conductor is never repeated as a
        // top-level row (MCP h2a_run workers are background, unlinked rows).
        const consultChildIds = new Set<string>();
        const collectChildIds = (children: readonly RightPanelDelegatedChild[] | undefined): void => {
          for (const ch of children ?? []) {
            consultChildIds.add(ch.id);
            if (ch.sessionId !== undefined) consultChildIds.add(ch.sessionId);
          }
        };
        for (const deleg of consultDelegBySession.values()) collectChildIds(deleg.children);
        for (const u of unpinnedLive) collectChildIds(u.row.delegatedChildren);
        const unpinnedShown = unpinnedLive.filter(
          (u) =>
            !consultChildIds.has(u.row.id) &&
            !(u.registryId !== undefined && consultChildIds.has(u.registryId)),
        );
        const consultConvs = new Set([...liveByConvId.keys()]);
        for (const u of unpinnedLive) if (u.convId) consultConvs.add(u.convId);
        const liveIds = nativeInventory.sessions.filter((s) => s.status === "running" || s.status === "stopping");
        const consultSeen = new Set([...unpinnedSeen, ...liveIds.map((s) => s.id)]);
        for (const s of collectUnpinnedStopped(registryEntries, srcRootConsult, consultGroupedProjects,
          consultSeen, consultConvs, localIndexedGroups, consultRoles, currentBootId, externalByConvId)) {
          unpinnedShown.push({ project: s.project, ...(s.convId ? { convId: s.convId } : {}), row: s });
        }

        const consultTrackSources: TrackProjectSource[] = (() => {
          if (opts.trackSources !== undefined) return [...opts.trackSources];
          const byKey = new Map<string, TrackProjectSource>();
          const pushProj = (project: string, cwd: string, requireExistingDir: boolean): void => {
            const resolved = resolveJournalOfRecord(
              project,
              cwd,
              config?.rightPanel?.trackDirs,
              journalBoundaryFor(cwd, srcRootConsult, home),
            );
            const configuredOverride = config?.rightPanel?.trackDirs?.[project];
            if (requireExistingDir && !configuredOverride && !existsSync(resolved.trackDir)) {
              return;
            }
            const k = `${project}\u0000${resolved.trackDir}`;
            if (!byKey.has(k)) {
              byKey.set(k, {
                project,
                trackDir: resolved.trackDir,
                repoRoot: resolved.repoRoot,
              });
            }
          };
          for (const cand of consultCandidates) {
            if (!cand.project) continue;
            pushProj(cand.project, join(srcRootConsult, cand.project), true);
          }
          for (const { group: g } of localIndexedGroups) {
            if (!isLayoutGroupOpen(g)) continue;
            for (const proj of g.projects ?? []) {
              pushProj(proj, join(srcRootConsult, proj), true);
            }
          }
          return [...byKey.values()];
        })();

        const consultPortfolioKeyForProject = (project: string | undefined): string => {
          if (project !== undefined) {
            for (const { group, key } of localIndexedGroups) {
              if (group.projects?.includes(project)) return key;
            }
          }
          return SYNTHETIC_OTHER_GROUP_KEY;
        };

        const consultTrackCache = opts.trackCache ?? new TrackJournalCache({ env });
        const consultH2aQuestions = await readH2aMessageQuestions(
          h2aRootConsult,
          consultCandidates,
        );
        if (consultH2aQuestions.degraded) degraded = true;
        const baseConsultDegraded = degraded;

        const assembleConsultSnapshot = (
          trackResults: readonly TrackBatchEntry[],
        ): RightPanelSnapshot => {
          const trackProj = projectAttributedTrackOutputs({
            trackResults,
            candidates: consultCandidates,
            extraQuestions: [...cliQuestionDecisions, ...consultH2aQuestions.questions],
          });
          const consultationGroups: RightPanelWorkspace[] = localIndexedGroups.map(
            ({ group: g, key }) => {
              const { pinned: basePinned, unsupportedSchemaVersion } = resolvePinnedRowsForGroup({
                paneReceipts,
                group: g,
                home,
                registryEntries,
                liveByConvId,
                externalByConvId,
                roleByConvId: consultRoles.roleByConvId,
                profileByConvId: consultRoles.profileByConvId,
                ...(opts.forceGateway !== undefined ? { forceGateway: opts.forceGateway } : {}),
                currentBootId,
              });
              const liveSessions: RightPanelSession[] = [];
              const pinned: RightPanelPinnedRow[] = basePinned.map((pin) => {
                const live = liveByConvId.get(pin.convId);
                const deleg = consultDelegBySession.get(pin.convId);
                const children = deleg?.children ?? [];
                const delegDegraded = deleg?.degraded === true;
                const delegReason = deleg?.degradedReason;
                if (!live) return {
                  ...pin,
                  ...(children.length > 0 ? { delegatedChildren: children } : {}),
                  ...(delegDegraded ? { delegatedDegraded: true } : {}),
                  ...(delegReason !== undefined ? { delegatedDegradedReason: delegReason } : {}),
                };
                let liveStatus = live.status;
                if (trackProj.ownerGateSessions.has(live.id)) liveStatus = "question";
                else if (trackProj.pendingDecisionSessions.has(live.id)) liveStatus = "decision";
                const resolvedProj = live.project ?? pin.project;
                const resolvedWs = live.workspace ?? pin.workspace;
                liveSessions.push({
                  ...live,
                  status: liveStatus,
                  label: pin.label,
                  ...(pin.role !== undefined ? { role: pin.role } : {}),
                  ...(pin.profile !== undefined ? { profile: pin.profile } : {}),
                  ...(resolvedProj !== undefined ? { project: resolvedProj } : {}),
                  ...(resolvedWs !== undefined ? { workspace: resolvedWs } : {}),
                  ...(children.length > 0
                    ? {
                        delegatedNames: children.filter(inDefaultView).map((ch) => ch.label),
                        delegatedChildren: children,
                      }
                    : {}),
                  ...(delegDegraded ? { delegatedDegraded: true } : {}),
                  ...(delegReason !== undefined ? { delegatedDegradedReason: delegReason } : {}),
                });
                return {
                  ...pin,
                  status: liveStatus,
                  ...(children.length > 0 ? { delegatedChildren: children } : {}),
                  ...(delegDegraded ? { delegatedDegraded: true } : {}),
                  ...(delegReason !== undefined ? { delegatedDegradedReason: delegReason } : {}),
                };
              });
              const pinnedLiveCount = liveSessions.length;
              const groupProjects = new Set(g.projects ?? []);
              for (const u of unpinnedShown) {
                if (!groupProjects.has(u.project)) continue;
                let status = u.row.status;
                if (trackProj.ownerGateSessions.has(u.row.id)) status = "question";
                else if (trackProj.pendingDecisionSessions.has(u.row.id)) status = "decision";
                liveSessions.push({ ...u.row, status });
              }
              const unpinnedCount = liveSessions.length - pinnedLiveCount;
              const isQuarantined =
                unsupportedSchemaVersion !== undefined || g.readOnlyReason !== undefined;
              const isClosed = !isLayoutGroupOpen(g);
              const stoppedCount = pinned.filter((p) => p.stoppedByOwner === true).length;
              const activeCount = pinned.filter(
                (p) => p.sessionId !== undefined || p.activeElsewhere !== undefined,
              ).length;
              const unavailableReason =
                !writers.registryKnown
                  ? "registry unreadable"
                  : !nativeInventory.complete && liveSessions.length === 0 && pinned.length === 0
                    ? (nativeInventory.hosts.find((h) => h.reason)?.reason ?? "native host unavailable")
                    : undefined;
              const hydrationState: RightPanelWorkspaceHydrationState = isQuarantined
                ? "quarantined"
                : isClosed
                  ? "closed"
                  : unavailableReason !== undefined
                    ? "unavailable"
                    : pinned.length > 0 || liveSessions.length > 0
                      ? "ready"
                      : "empty";
              return {
                title: g.title,
                groupKey: key,
                ...(isValidUlid(g.id) ? { groupId: g.id } : {}),
                ...(isValidUlid(g.parentGroupId) ? { parentGroupId: g.parentGroupId } : {}),
                isConfiguredGroup: true,
                ...(g.permanent === true ? { permanent: true } : {}),
                ...(typeof g.managerConvId === "string" && g.managerConvId.length > 0 ? { managerConvId: g.managerConvId } : {}),
                ...(g.order !== undefined ? { order: g.order } : {}),
                ...(g.readOnlyReason !== undefined ? { readOnlyReason: g.readOnlyReason } : {}),
                ...(g.open !== undefined ? { open: g.open } : {}),
                loaded: true,
                hydrationState,
                ...(unavailableReason !== undefined ? { unavailableReason } : {}),
                ...(Array.isArray(g.projects) ? { members: [...g.projects] } : {}),
                ...projectWorkspaceAssignments(g),
                ...(pinned.length > 0
                  ? { pinSummary: { total: pinned.length, stoppedByOwner: stoppedCount, active: activeCount } }
                  : {}),
                sessionCount: pinned.length + unpinnedCount,
                sessions: liveSessions,
                pinned,
                ...(unsupportedSchemaVersion !== undefined ? { unsupportedSchemaVersion } : {}),
              };
            },
          );
          // Live sessions of a project outside every portfolio: one synthetic
          // `other` tab, as in the station mode (never dropped).
          const otherRows: RightPanelSession[] = unpinnedShown
            .filter((u) => !consultGroupedProjects.has(u.project))
            .map((u) => {
              let status = u.row.status;
              if (trackProj.ownerGateSessions.has(u.row.id)) status = "question";
              else if (trackProj.pendingDecisionSessions.has(u.row.id)) status = "decision";
              return { ...u.row, status };
            })
            .sort(
              (a, b) =>
                (a.project ?? "").localeCompare(b.project ?? "", "en") ||
                a.label.localeCompare(b.label, "en") ||
                a.id.localeCompare(b.id, "en"),
            );
          if (otherRows.length > 0) {
            consultationGroups.push({
              title: "other",
              groupKey: SYNTHETIC_OTHER_GROUP_KEY,
              isConfiguredGroup: false,
              loaded: true,
              hydrationState: "ready",
              sessionCount: otherRows.length,
              sessions: otherRows,
              pinned: [],
            });
          }
          const consultInactive = layoutCfg.inactiveProjects ?? [];
          if (
            consultInactive.length > 0 &&
            !consultationGroups.some((w) => w.groupKey === SYNTHETIC_INACTIFS_GROUP_KEY)
          ) {
            consultationGroups.push({
              title: "Inactifs",
              groupKey: SYNTHETIC_INACTIFS_GROUP_KEY,
              isConfiguredGroup: false,
              open: false,
              loaded: true,
              hydrationState: "closed",
              members: [...consultInactive],
              sessionCount: 0,
              sessions: [],
              pinned: [],
            });
          }
          return buildRightPanelSnapshot({
            currentSessionId: opts.currentSessionId,
            groups: withSeats(consultationGroups),
            decisions: trackProj.decisions,
            ...(trackProj.decisionsDegraded.length > 0
              ? { decisionsDegraded: trackProj.decisionsDegraded }
              : {}),
            ...(trackProj.trackItems.length > 0 || trackResults.length > 0
              ? { trackItems: trackProj.trackItems }
              : {}),
            ...(trackProj.trackDegraded.length > 0
              ? { trackDegraded: trackProj.trackDegraded }
              : {}),
            ...(opts.seenDecisionKeys ? { seenDecisionKeys: opts.seenDecisionKeys } : {}),
            degraded: baseConsultDegraded || trackProj.hasDegraded,
            partition,
          });
        };

        const progressiveConsult = opts.progressivePortfolios;
        if (progressiveConsult === undefined) {
          const syncResults = await readTrackProjectBatch(consultTrackCache, consultTrackSources);
          const consultSnapshot = assembleConsultSnapshot(syncResults);
          opts.snapshotCache?.set(partition, nowMs, consultSnapshot);
          return consultSnapshot;
        }

        // L3 invariant in `--lazy` consultation mode: 0 Track calls before first paint;
        // defer Track decisions & Tracking reads cleanly after pass 1 renders.
        const consultPass1 = assembleConsultSnapshot([]);
        opts.snapshotCache?.set(partition, nowMs, consultPass1);
        if (consultTrackSources.length > 0) {
          void (async () => {
            try {
              await new Promise<void>((resolve) => setImmediate(resolve));
              if (progressiveConsult.isAborted?.()) return;
              const openKeys = localIndexedGroups
                .filter(({ group: g }) => isLayoutGroupOpen(g))
                .map(({ key }) => key);
              const initialMatch = localIndexedGroups.find(
                (e) =>
                  e.key === progressiveConsult.initialTab ||
                  e.group.id === progressiveConsult.initialTab ||
                  e.group.title === progressiveConsult.initialTab,
              )?.key;
              const orderedKeys = [
                ...(initialMatch !== undefined ? [initialMatch] : []),
                ...openKeys.filter((k) => k !== initialMatch),
                SYNTHETIC_OTHER_GROUP_KEY,
              ];
              const hydratedKeys = new Set<string>();
              const accTrackResults: TrackBatchEntry[] = [];
              for (const gKey of orderedKeys) {
                if (progressiveConsult.isAborted?.()) return;
                if (hydratedKeys.has(gKey)) continue;
                hydratedKeys.add(gKey);
                const sources = consultTrackSources.filter(
                  (src) => consultPortfolioKeyForProject(src.project) === gKey,
                );
                if (sources.length === 0) continue;
                const batch = await readTrackProjectBatch(consultTrackCache, sources);
                if (progressiveConsult.isAborted?.()) return;
                accTrackResults.push(...batch);
                const nextSnap = assembleConsultSnapshot(accTrackResults);
                opts.snapshotCache?.set(partition, nowMs, nextSnap);
                progressiveConsult.onPortfolioHydrated(nextSnap);
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            } catch {
              // Best-effort deferred Track read in consultation mode.
            }
          })();
        }
        return consultPass1;
      }
    }

    const hostView: HostViewSnapshot = {
      tmux: tmuxView,
      native: {
        known: true,
        complete: nativeInventory.complete,
        sessions: nativeInventory.sessions
          .filter((s) => s.status === "running")
          // S2: the facet enters the photo through `applicationForeground`,
          // as in the parent photo (`rt/restore.ts:310`).
          .map((s) => ({
            name: s.id,
            controlled: s.controlled,
            socketPath: s.socketPath,
            ...(typeof s.applicationFacet === "string"
              ? {
                  applicationFacet: s.applicationFacet,
                  applicationIncarnation: s.applicationIncarnation ?? null,
                  foregroundProcessGroup: s.foregroundProcessGroup ?? null,
                  foregroundRevision: s.foregroundRevision ?? 0,
                }
              : {}),
          })),
      },
    };
    const liveView = managedLiveLookupFromSnapshot(hostView);
    const evidence: LegacySessionEvidence = {
      home,
      liveTmuxSessions: tmuxView.known ? tmuxView.sessions : [],
    };
    const srcRoot = join(home, "src");
    const closedProjects = new Set<string>();
    const localConfiguredEntries: Array<{ group: LayoutGroup; key: string; index: number }> = [];
    for (let idx = 0; idx < layoutCfg.groups.length; idx += 1) {
      const group = layoutCfg.groups[idx]!;
      if (group.remote) continue;
      localConfiguredEntries.push({ group, key: layoutGroupKey(group, idx), index: idx });
      if (!isLayoutGroupOpen(group) && Array.isArray(group.projects)) {
        for (const p of group.projects) closedProjects.add(p);
      }
    }
    const groupConfigByKey = new Map(localConfiguredEntries.map((e) => [e.key, e.group]));
    const openConfiguredEntries = localConfiguredEntries.filter(({ group }) =>
      isLayoutGroupOpen(group),
    );
    const progressive = opts.progressivePortfolios;
    const resolveProgressiveInitialKey = (rawInitial: string | undefined): string | undefined => {
      if (rawInitial === undefined) return undefined;
      const byKey = openConfiguredEntries.find((e) => e.key === rawInitial);
      if (byKey) return byKey.key;
      const byId = openConfiguredEntries.find((e) => e.group.id === rawInitial);
      if (byId) return byId.key;
      const byTitle = openConfiguredEntries.find((e) => e.group.title === rawInitial);
      if (byTitle) return byTitle.key;
      return undefined;
    };
    const earlyInitialGroupKey =
      progressive !== undefined
        ? (resolveProgressiveInitialKey(progressive.initialTab) ?? openConfiguredEntries[0]?.key)
        : undefined;

    // ARCH.md §1 L3.3: in progressive mode, NEVER resolve custom titles across
    // ALL open groups before pass 1. Restrict pass 1 title reads strictly to
    // the initial group's projects and expand lazily as each portfolio hydrates.
    const allowedTitleProjects: Set<string> | undefined =
      progressive !== undefined && earlyInitialGroupKey !== undefined
        ? new Set(groupConfigByKey.get(earlyInitialGroupKey)?.projects ?? [])
        : undefined;

    const titleMemo = new Map<string, string | undefined>();
    const customTitleFor = (cwd: string, convId: string): string | undefined => {
      const proj = projectForCwd(srcRoot, cwd);
      if (proj !== undefined && closedProjects.has(proj)) return undefined;
      if (
        allowedTitleProjects !== undefined &&
        proj !== undefined &&
        !allowedTitleProjects.has(proj)
      ) {
        return undefined;
      }
      const memoKey = `${cwd}\u0000${convId}`;
      if (titleMemo.has(memoKey)) return titleMemo.get(memoKey);
      const title = readConversationCustomTitle(home, cwd, convId);
      titleMemo.set(memoKey, title);
      return title;
    };
    const resolution = reconcileRunConvIds(
      registryEntries,
      customTitleFor,
      evidence,
    );
    const discovered = registrySessions(
      home,
      registryEntries,
      resolution,
      evidence,
      liveView,
      registryUnreadable,
      currentBootId,
    ).filter(isRestorableDiscoveredSession);

    const h2aRoot = resolvePanelH2aRoot(home, opts.h2aRoot ?? env.H2A_ROOT);
    const presence = await readPresenceWorkRecords(h2aRoot, nowMs, env, opts.signal, currentBootId, currentBootTimeMs);
    if (presence.degraded) degraded = true;
    const roleMaps = resolveRoleMaps({
      h2aRoot,
      registryEntries,
      presenceRecords: presence.records,
      groups: layoutCfg.groups,
    });

    // Map session id -> presence work records (for status derivation & §7.3 actor matching).
    const presenceBySession = new Map<string, PresenceWorkRecord[]>();
    for (const rec of presence.records) {
      for (const sid of [rec.nativeSession, rec.tmuxSession]) {
        if (!sid) continue;
        const list = presenceBySession.get(sid) ?? [];
        list.push(rec);
        presenceBySession.set(sid, list);
      }
    }

    // Filter discovered human sessions down to positively LIVE sessions using
    // `resolveNativeOwner` (`nt/fleet.ts`) for native sessions.
    type LiveCandidate = {
      id: string;
      convId?: string | undefined;
      label: string;
      laneFallback?: string | undefined;
      mission?: string | undefined;
      project: string;
      workspace?: string | undefined;
      scope?: string | undefined;
      cwd: string;
      tool: string;
      role?: string | undefined;
      profile?: string | undefined;
      mtimeMs: number;
      lastActivityAt?: number;
      ambiguous: boolean;
      displayedHere: boolean;
      controlledElsewhere: boolean;
      /** S2: the registry `convId` equals the plan-resolved `sid`. */
      resumeConversationVerified: boolean;
      workStatus?: string;
      instances: string[];
      /** Agent CLI outside h2a, listed read-only (process + cwd). */
      unmanaged?: boolean;
      unmanagedProcess?: RightPanelSession["unmanagedProcess"];
      readOnlyConversation?: RightPanelSession["readOnlyConversation"];
      identityDetails?: RightPanelSession["identityDetails"];
      /** Registry row of a session added beyond the restore discovery. */
      extraRegistryId?: string;
    };

    const liveCandidates: LiveCandidate[] = [];
    const seenSessionIds = new Set<string>();
    // A session in a sub-directory or worktree of a configured project
    // belongs to that project (grouped under its portfolio).
    const stationConfiguredProjects = new Set<string>(
      localConfiguredEntries.flatMap(({ group }) => group.projects ?? []),
    );
    const convIdByRegistryId = new Map<string, string | undefined>(
      registryEntries.map((entry) => [entry.id, entry.convId]),
    );
    const registryByIdMap = new Map<string, RegistryEntry>(
      registryEntries.map((entry) => [entry.id, entry]),
    );

    const pushCandidate = (
      session: DiscoveredSession,
      id: string,
      ambiguous: boolean,
      controlled: boolean,
      startedAt?: number,
    ): void => {
      if (seenSessionIds.has(id)) return;
      seenSessionIds.add(id);
      const recs = presenceBySession.get(id) ?? [];
      const workStatus = recs.find((r) => r.workStatus)?.workStatus;
      // S2 D1 guard: the restart path resumes with the registry `convId`,
      // so the gesture is offered only when it equals the plan-resolved `sid`.
      const registryEntry =
        session.registryId !== undefined
          ? registryByIdMap.get(session.registryId)
          : undefined;
      const registryConvId =
        session.registryId !== undefined
          ? convIdByRegistryId.get(session.registryId)
          : undefined;
      const resolvedRole =
        (registryConvId ? roleMaps.roleByConvId.get(registryConvId) : undefined) ??
        roleMaps.roleBySessionId.get(id) ??
        normalizeDisplayRole(registryEntry?.role);
      const project = projectForCwdInLayout(srcRoot, session.cwd, stationConfiguredProjects) ?? session.project;
      const lane = laneName(id, registryEntry, project);
      liveCandidates.push({
        id,
        convId: registryConvId,
        label: session.label ?? session.project,
        mission: lane.text,
        ...(lane.fallback ? { laneFallback: lane.text } : {}),
        project,
        scope: session.hostKind === "local-native" ? workspaceScopeForCwd(srcRoot, session.cwd) : undefined,
        cwd: session.cwd,
        tool: session.tool,
        ...(session.hostKind === "local-tmux" ? { readOnlyConversation: registeredConversation(registryEntry) } : {}),
        ...(resolvedRole !== undefined ? { role: resolvedRole } : {}),
        ...sessionProfile(roleMaps, id, registryConvId),
        mtimeMs: session.mtimeMs,
        ...activityTime(startedAt),
        ambiguous,
        displayedHere: id === opts.currentSessionId,
        controlledElsewhere: controlled && id !== opts.currentSessionId,
        resumeConversationVerified:
          registryConvId !== undefined &&
          registryConvId !== "" &&
          session.sid !== "" &&
          registryConvId === session.sid,
        ...(workStatus ? { workStatus } : {}),
        instances: recs.map((r) => r.instance),
      });
    };

    for (const session of discovered) {
      if (session.hostAmbiguous) {
        const id = session.managedName ?? session.registryId ?? session.sid;
        pushCandidate(session, id, true, false);
        continue;
      }
      if (session.hostKind === "local-native" && session.managedName) {
        const owner = resolveNativeOwner(session.managedName, nativeInventory);
        if (owner.state === "found" && owner.session.status === "running") {
          pushCandidate(
            session,
            session.managedName,
            false,
            owner.session.controlled === true,
            owner.session.startedAt,
          );
        } else if (owner.state === "ambiguous-owner") {
          pushCandidate(session, session.managedName, true, false);
        } else if (owner.state === "unknown") {
          degraded = true;
        }
        continue;
      }
      if (session.hostKind === "local-tmux" && session.managedName) {
        if (
          tmuxView.known &&
          tmuxView.sessions.some((s) => s.name === session.managedName)
        ) {
          pushCandidate(session, session.managedName, false, false);
        }
      }
    }

    // Every LIVE session of a workspace is listed, attached or not: the
    // restore discovery above admits only human, resolvable rows, so a live
    // background launch (`--no-attach --background`, MCP h2a_run) or one
    // started in a sub-directory of a configured project is added here, and
    // agent CLIs running outside h2a are listed read-only (unmanaged).
    for (const entry of registryEntries) {
      const live = resolveUnpinnedLiveSession({
        entry,
        srcRoot,
        configuredProjects: stationConfiguredProjects,
        nativeInventory,
        tmuxView,
        currentBootId,
      });
      if (!live || seenSessionIds.has(live.id)) continue;
      seenSessionIds.add(live.id);
      const recs = presenceBySession.get(live.id) ?? [];
      const workStatus = recs.find((r) => r.workStatus)?.workStatus;
      const role =
        (entry.convId ? roleMaps.roleByConvId.get(entry.convId) : undefined) ??
        roleMaps.roleBySessionId.get(live.id) ??
        normalizeDisplayRole(entry.role);
      const seen = Date.parse(entry.lastSeenAt);
      const lane = laneName(live.id, entry, live.project);
      liveCandidates.push({
        id: live.id,
        ...(entry.convId ? { convId: entry.convId } : {}),
        label: entry.label ?? live.id,
        mission: lane.text,
        ...(lane.fallback ? { laneFallback: lane.text } : {}),
        project: live.project,
        scope: entry.kind === "local-native" ? workspaceScopeForCwd(srcRoot, entry.cwd) : undefined,
        cwd: entry.cwd,
        tool: entry.tool,
        ...(entry.kind === "local-tmux" ? { readOnlyConversation: registeredConversation(entry) } : {}),
        ...(role !== undefined ? { role } : {}),
        ...sessionProfile(roleMaps, live.id, entry.convId),
        mtimeMs: Number.isFinite(seen) ? seen : 0,
        ...activityTime(live.startedAt),
        ambiguous: false,
        displayedHere: live.id === opts.currentSessionId,
        controlledElsewhere: live.controlled && live.id !== opts.currentSessionId,
        resumeConversationVerified: false,
        ...(workStatus ? { workStatus } : {}),
        instances: recs.map((r) => r.instance),
        extraRegistryId: entry.id,
      });
    }
    for (const u of resolveUnmanagedRows({
      srcRoot,
      configuredProjects: stationConfiguredProjects,
      registryEntries,
      nativeInventory,
      nowMs,
      home,
      env,
      presence: presence.records,
      listClaudeSessions: opts.activeWriterProbes?.listClaudeSessions,
      ...(opts.unmanagedProbe !== undefined ? { probe: opts.unmanagedProbe } : {}),
      managedTmuxPanePids: await collectManagedTmuxPanePids({
        registryEntries,
        env,
        nowMs,
        ...(opts.listManagedTmuxPanes !== undefined ? { listPanes: opts.listManagedTmuxPanes } : {}),
      }),
      roleByConvId: roleMaps.roleByConvId,
      profileByConvId: roleMaps.profileByConvId,
    })) {
      if (seenSessionIds.has(u.row.id)) continue;
      seenSessionIds.add(u.row.id);
      liveCandidates.push({
        id: u.row.id,
        ...(u.convId !== undefined ? { convId: u.convId } : {}),
        label: u.row.label,
        ...(u.row.laneFallback !== undefined ? { laneFallback: u.row.laneFallback } : {}),
        project: u.project,
        workspace: u.row.workspace,
        cwd: u.row.unmanagedProcess?.cwd ?? join(srcRoot, u.project),
        tool: u.row.tool ?? "unknown",
        ...(u.row.role !== undefined ? { role: u.row.role } : {}),
        ...(u.row.profile !== undefined ? { profile: u.row.profile } : {}),
        mtimeMs: 0,
        ...activityTime(u.row.lastActivityAt),
        ambiguous: false,
        displayedHere: false,
        controlledElsewhere: false,
        resumeConversationVerified: false,
        instances: [],
        unmanaged: true,
        unmanagedProcess: u.row.unmanagedProcess,
        identityDetails: u.row.identityDetails,
      });
    }

    // Resolve Track journals of record for EVERY project represented in live sessions
    // (or explicit `opts.trackSources`), deduplicated by `(project, trackDir)`.
    // Missing/unreadable stores are NEVER silently omitted (`PANEL §4.3`, L1.4):
    // they emit a per-project `decisionsDegraded` entry while other stores stay intact.
    const portfolioKeyForProject = (project: string | undefined): string => {
      if (project !== undefined) {
        for (const { group, key } of localConfiguredEntries) {
          if (group.projects?.includes(project)) return key;
        }
      }
      return SYNTHETIC_OTHER_GROUP_KEY;
    };

    const trackSources: TrackProjectSource[] = (() => {
      if (opts.trackSources !== undefined) return [...opts.trackSources];
      const byKey = new Map<string, TrackProjectSource>();
      for (const c of liveCandidates) {
        if (!c.project) continue;
        const resolved = resolveJournalOfRecord(
          c.project,
          c.cwd,
          config?.rightPanel?.trackDirs,
          journalBoundaryFor(c.cwd, srcRoot, home),
        );
        const key = `${c.project}\u0000${resolved.trackDir}`;
        if (!byKey.has(key)) {
          byKey.set(key, {
            project: c.project,
            trackDir: resolved.trackDir,
            repoRoot: resolved.repoRoot,
          });
        }
      }
      for (const { group } of openConfiguredEntries) {
        for (const project of group.projects ?? []) {
          const projectCwd = join(srcRoot, project);
          const resolved = resolveJournalOfRecord(
            project,
            projectCwd,
            config?.rightPanel?.trackDirs,
            journalBoundaryFor(projectCwd, srcRoot, home),
          );
          if (!config?.rightPanel?.trackDirs?.[project] && !existsSync(resolved.trackDir)) {
            continue;
          }
          const key = `${project}\u0000${resolved.trackDir}`;
          if (!byKey.has(key)) {
            byKey.set(key, {
              project,
              trackDir: resolved.trackDir,
              repoRoot: resolved.repoRoot,
            });
          }
        }
      }
      return [...byKey.values()];
    })();

    const trackCache =
      opts.trackCache ?? new TrackJournalCache({ env });

    const initialGroupKey =
      progressive !== undefined
        ? (earlyInitialGroupKey ??
            portfolioKeyForProject(
              liveCandidates.find((c) => !closedProjects.has(c.project))?.project,
            ))
        : undefined;

    const readTrackBatch = (sources: readonly TrackProjectSource[]) =>
      readTrackProjectBatch(trackCache, sources);

    // ARCH.md §1 L3.2 & L3.5: in progressive interactive startup, make ZERO
    // Track calls during pass 1 startup; defer Track reads to background
    // hydration after portfolio rows are interactive.
    const initialTrackResults =
      progressive !== undefined
        ? []
        : await readTrackBatch(trackSources);

    // h2a-message question sources (`PANEL §4.3`, `PANEL:451`, L1 Étape 3).
    const h2aQuestions = await readH2aMessageQuestions(h2aRoot, liveCandidates);
    if (h2aQuestions.degraded) degraded = true;

    // F9-provenanced delegated executions and L2 sub-agents per live parent session.
    const mcpAttestations = readMcpAttestationsCached(h2aRoot);
    const subagentProjection = await readSubagentRegistryProjection(
      h2aRoot,
      opts.subagentProjector,
      opts.subagentProjectorOptions,
    );
    const registryById = new Map<string, RegistryEntry>(
      registryEntries.map((e) => [e.id, e]),
    );
    const hasActiveDelegationCandidates = registryEntries.some(
      (e) =>
        (e.sessionClass === "background" || e.role === "job") &&
        e.jobState !== "done" &&
        !(
          e.sessionClass === "background" &&
          e.endedAt !== undefined &&
          e.jobState !== "failed"
        ),
    );
    const liveTmuxSessions = tmuxView.known ? tmuxView.sessions : [];
    let unattributedDelegatedDegraded = subagentProjection.incomplete;
    const delegatedByCandidate = new Map<
      string,
      { children: RightPanelDelegatedChild[]; degraded: boolean; degradedReason?: string }
    >();
    for (const c of liveCandidates) {
      const children = localClaudeChildren(c.tool, c.cwd, c.convId, c.unmanagedProcess, { home, env }, nowMs);
      const projected = c.unmanaged === true ? { children, degraded: false } : projectChildrenWithActivity({
        parentSessionId: c.id,
        parentConversationId: c.convId,
        parentInstances: c.instances,
        parentTool: c.tool,
        registryEntries,
        registryKnown: registryRead.state === "ok",
        registryById,
        nativeInventory,
        liveTmuxSessions,
        mcpAttestations,
        subagentProjection,
        hasActiveDelegationCandidates,
        roleBySessionId: roleMaps.roleBySessionId,
      });
      if (c.unmanaged !== true) projected.children.push(...children);
      if (projected.degraded) unattributedDelegatedDegraded = true;
      delegatedByCandidate.set(c.id, projected);
    }

    const computeRestorable = (
      scanned: DiscoveredSession[],
    ): { byGroupKey: Map<string, RightPanelRestorableRow[]>; planRefused?: string } => {
      if (opts.scanCache === undefined) {
        return { byGroupKey: new Map() };
      }
      if (registryRead.state === "unknown") {
        return { byGroupKey: new Map(), planRefused: registryRead.reason };
      }
      const plan = buildRestorePlan(
        {
          home,
          config: layoutCfg,
          registryRead: {
            state: "ok",
            entries: registryEntries,
            unreadable: registryUnreadable,
          },
          scanned,
          hostView,
          evidence,
          customTitleFor,
          remoteTabs: [],
        },
        { currentBootId },
      );
      if (!plan.ok) {
        return { byGroupKey: new Map(), planRefused: plan.refusalDetail ?? "unknown" };
      }
      const liveManagedNames = new Set(liveCandidates.map((c) => c.id));
      return {
        byGroupKey: stationRestorableFromPlan({
          layoutCfg,
          plan,
          liveManagedNames,
          hostView,
          registryEntries,
          ...(opts.forceGateway !== undefined ? { forceGateway: opts.forceGateway } : {}),
          currentBootId,
        }),
      };
    };

    const baseDegraded = degraded;
    const liveManagedNamesCount = (
      sessions: readonly unknown[],
      restorable: readonly { reason: string }[] | undefined,
    ): number =>
      sessions.length +
      (restorable ?? []).filter(
        (row) => row.reason !== "unclassified-scan" && row.reason !== "per-project-scan-cap",
      ).length;

    const liveConvIdSet = new Set<string>();
    for (const entry of registryEntries) {
      if (!entry.convId || entry.endedAt !== undefined || isEntryStoppedByOwner(entry, { currentBootId })) continue;
      const managedName =
        entry.tmuxSession ??
        (entry.id.startsWith("h2a-") ? entry.id : localSessionName(entry.id));
      const cConv = liveCandidates.find((c) => c.id === managedName)?.convId;
      if (seenSessionIds.has(managedName) && (!cConv || cConv === entry.convId)) liveConvIdSet.add(entry.convId);
    }

    const withSeats = projectConductorSeats(h2aRoot, srcRoot, presence.records, nativeInventory,
      new Map(liveCandidates.map(({ id, cwd }) => [id, cwd])), opts);
    const assemblePassSnapshot = (
      trackResults: readonly TrackBatchEntry[],
      restorableResult: { byGroupKey: Map<string, RightPanelRestorableRow[]>; planRefused?: string },
      loadedKeys: ReadonlySet<string> | undefined,
    ): RightPanelSnapshot => {
      const trackProj = projectAttributedTrackOutputs({
        trackResults,
        candidates: liveCandidates,
        extraQuestions: [...cliQuestionDecisions, ...h2aQuestions.questions],
      });
      const localDegraded = baseDegraded || trackProj.hasDegraded;
      const decisionsDegraded = trackProj.decisionsDegraded;
      const ownerGateSessions = trackProj.ownerGateSessions;
      const pendingDecisionSessions = trackProj.pendingDecisionSessions;
      const decisions = trackProj.decisions;

      const stationChildIds = new Set<string>();
      for (const deleg of delegatedByCandidate.values()) {
        for (const ch of deleg.children) {
          stationChildIds.add(ch.id);
          if (ch.sessionId !== undefined) stationChildIds.add(ch.sessionId);
        }
      }
      const shownCandidates = liveCandidates.filter(
        (c) =>
          c.extraRegistryId === undefined ||
          (!stationChildIds.has(c.id) && !stationChildIds.has(c.extraRegistryId)),
      );
      const liveSessions: PanelLiveSession[] = shownCandidates.map((c) => {
        let status: RightPanelSessionStatus;
        if (c.ambiguous) {
          status = "unknown";
        } else if (ownerGateSessions.has(c.id)) {
          status = "question";
        } else if (pendingDecisionSessions.has(c.id)) {
          status = "decision";
        } else if (c.workStatus === "blocked" || c.workStatus === "out-of-tokens") {
          status = "blocked";
        } else if (c.workStatus === "paused") {
          status = "paused";
        } else if (c.workStatus === "working") {
          status = "running";
        } else if (presence.degraded && !c.unmanaged) {
          status = "unknown";
        } else {
          status = "idle";
        }
        const deleg = delegatedByCandidate.get(c.id) ?? { children: [], degraded: false };
        return {
          id: c.id,
          ...(c.convId !== undefined ? { convId: c.convId } : {}),
          label: c.label,
          ...(c.laneFallback !== undefined ? { laneFallback: c.laneFallback } : {}),
          ...(c.mission ? { mission: c.mission } : {}),
          project: c.project,
          workspace: c.workspace ?? conductorWorkspace(c.role, srcRoot, c.cwd),
          scope: c.scope,
          ...(c.unmanaged === true ? { unmanaged: true } : {}),
          ...(c.unmanagedProcess ? { unmanagedProcess: c.unmanagedProcess } : {}),
          ...(c.readOnlyConversation !== undefined ? { readOnlyConversation: c.readOnlyConversation } : {}),
          ...(c.identityDetails !== undefined ? { identityDetails: c.identityDetails } : {}),
          cwd: c.cwd,
          tool: c.tool,
          ...(c.role !== undefined ? { role: c.role } : {}),
          ...(c.profile !== undefined ? { profile: c.profile } : {}),
          mtimeMs: c.mtimeMs,
          ...activityTime(c.lastActivityAt),
          status,
          displayedHere: c.displayedHere,
          controlledElsewhere: c.controlledElsewhere,
          resumeConversationVerified: c.resumeConversationVerified,
          compatGuard: opts.draftDoubles?.compatGuardForSession?.(c.id) ?? false,
          draftCapability:
            opts.draftDoubles?.draftCapabilityForSession?.(c.id) ??
            "refused-no-capability",
          draftRecovery: opts.draftDoubles?.draftRecoveryForSession?.(c.id) ?? "none",
          delegatedNames: deleg.children.filter(inDefaultView).map((ch) => ch.label),
          delegatedChildren: deleg.children,
          delegatedDegraded: deleg.degraded,
          ...(deleg.degradedReason !== undefined
            ? { delegatedDegradedReason: deleg.degradedReason }
            : {}),
        };
      });

      // L5: live conversations by convId so pinned rows in NORMAL mode show
      // live state (never relaunch tokens for running pins). Sync over the
      // already-collected native inventory: zero added I/O on this path.
      const livePinMap = new Map<string, RightPanelSession>();
      for (const entry of registryEntries) {
        if (!entry.convId || entry.endedAt !== undefined || isEntryStoppedByOwner(entry, { currentBootId })) continue;
        const managedName =
          entry.tmuxSession ??
          (entry.id.startsWith("h2a-") ? entry.id : localSessionName(entry.id));
        const owner = resolveNativeOwner(managedName, nativeInventory);
        if (owner.state !== "found" || owner.session.status !== "running") continue;
        const proj =
          entry.cwd !== undefined
            ? (projectForCwd(srcRoot, entry.cwd) ?? formatWorkspaceRepoName(entry.cwd))
            : undefined;
        livePinMap.set(entry.convId, {
          id: managedName,
          label: entry.label ?? managedName,
          status: "running",
          ...activityTime(owner.session.startedAt),
          ...(proj !== undefined ? { project: proj, workspace: conductorWorkspace(roleMaps.roleByConvId.get(entry.convId), srcRoot, entry.cwd) ?? formatWorkspaceRepoName(proj) } : {}),
          scope: workspaceScopeForCwd(srcRoot, entry.cwd),
          ...sessionProfile(roleMaps, managedName, entry.convId),
          displayedHere: managedName === opts.currentSessionId,
          controlledElsewhere:
            owner.session.controlled === true && managedName !== opts.currentSessionId,
          tool: entry.tool,
        });
      }
      // Reattach resumed live sessions (including unmanaged `claude --resume`)
      // to their pinned conductor by exact conversation id.
      for (const s of liveSessions) {
        if (!s.convId || livePinMap.has(s.convId)) continue;
        liveConvIdSet.add(s.convId);
        livePinMap.set(s.convId, {
          id: s.id,
          convId: s.convId,
          label: s.label,
          status: s.status,
          ...activityTime(s.lastActivityAt),
          project: s.project,
          workspace: s.workspace ?? formatWorkspaceRepoName(s.project),
          scope: s.scope,
          ...(s.role !== undefined ? { role: s.role } : {}),
          ...(s.profile !== undefined ? { profile: s.profile } : {}),
          displayedHere: s.displayedHere,
          controlledElsewhere: s.controlledElsewhere,
          tool: s.tool,
          ...(s.unmanaged === true ? { unmanaged: true } : {}),
          ...(s.unmanagedProcess !== undefined ? { unmanagedProcess: s.unmanagedProcess } : {}),
        });
      }

      const restorableByKey = restorableResult.byGroupKey;
      // inc5-5 (gap 1): pinned rows are resolved once per configured group; a
      // live session that runs a pinned conversation is placed under the pin
      // (its portfolio, its workspace, its role), never under `other`.
      const pinnedByGroupKey = new Map<string, readonly RightPanelPinnedRow[]>();
      for (const { group, key } of localConfiguredEntries) {
        if (!Array.isArray(group.pinned) || group.pinned.length === 0) continue;
        pinnedByGroupKey.set(
          key,
          resolvePinnedRowsForGroup({
            paneReceipts,
            group,
            home,
            registryEntries,
            liveByConvId: livePinMap,
            roleByConvId: roleMaps.roleByConvId,
            profileByConvId: roleMaps.profileByConvId,
            ...(opts.forceGateway !== undefined ? { forceGateway: opts.forceGateway } : {}),
            currentBootId,
          }).pinned,
        );
      }
      const placedLiveSessions = placeLiveSessionsUnderPins([
        ...liveSessions, ...collectUnpinnedStopped(registryEntries, srcRoot, stationConfiguredProjects,
          seenSessionIds, liveConvIdSet, localConfiguredEntries, roleMaps, currentBootId),
      ], [
        ...pinnedByGroupKey.values(),
      ]);
      // ARCH.md §1 L1.1 & L1.3: build headers from ALL configured local groups
      // (including empty open portfolios), then join live + restorable rows by
      // canonical `groupKey`. Synthetic `other` is appended only when non-empty.
      const baseGroups = groupPanelSessions(placedLiveSessions, layoutCfg);
      const byKey = new Map<string, RightPanelWorkspace>(
        baseGroups.map((w) => [w.groupKey ?? `title:${w.title}`, w]),
      );

      const makeWorkspace = (
        workspace: RightPanelWorkspace,
        restorable: readonly RightPanelRestorableRow[] | undefined,
      ): RightPanelWorkspace => {
        const wKey = workspace.groupKey ?? `title:${workspace.title}`;
        const cfgGroup = groupConfigByKey.get(wKey);
        const openFlag = cfgGroup?.open !== undefined ? { open: cfgGroup.open } : {};
        const isQuarantined =
          workspace.unsupportedSchemaVersion !== undefined ||
          workspace.readOnlyReason !== undefined ||
          cfgGroup?.readOnlyReason !== undefined;
        const isClosed = cfgGroup !== undefined && !isLayoutGroupOpen(cfgGroup);
        const isLoaded =
          loadedKeys === undefined ? true : isQuarantined || isClosed || loadedKeys.has(wKey);
        const loadedFlag = loadedKeys === undefined ? {} : { loaded: isLoaded };
        const unavailableReason =
          registryRead.state === "unknown"
            ? "registry unreadable"
            : !nativeInventory.complete &&
                isLoaded &&
                workspace.sessions.length === 0 &&
                (restorable?.length ?? 0) === 0
              ? (nativeInventory.hosts.find((h) => h.reason)?.reason ??
                  "native host unavailable")
              : undefined;
        const hydrationState: RightPanelWorkspaceHydrationState = isQuarantined
          ? "quarantined"
          : isClosed
            ? "closed"
            : !isLoaded
              ? "loading"
              : unavailableReason !== undefined
                ? "unavailable"
                : workspace.sessions.length > 0 || (restorable?.length ?? 0) > 0
                  ? "ready"
                  : "empty";
        const pins = Array.isArray(cfgGroup?.pinned) ? cfgGroup.pinned : [];
        let stoppedPins = 0;
        let activePins = 0;
        for (const pin of pins) {
          if (isConversationStoppedByOwner(registryEntries, { convId: pin.convId }, { currentBootId }).stoppedByOwner) {
            stoppedPins += 1;
          }
          if (liveConvIdSet.has(pin.convId)) {
            activePins += 1;
          }
        }
        // L5: resolve pinned rows in NORMAL mode too (previously only the
        // consultation path carried them, so pins were invisible, unclickable,
        // and unqueueable). Conditional attach keeps pin-less snapshots
        // byte-identical.
        const livePins =
          cfgGroup !== undefined && pins.length > 0
            ? (pinnedByGroupKey.get(wKey) ??
              resolvePinnedRowsForGroup({
                paneReceipts,
                group: cfgGroup,
                home,
                registryEntries,
                liveByConvId: livePinMap,
                roleByConvId: roleMaps.roleByConvId,
                profileByConvId: roleMaps.profileByConvId,
                ...(opts.forceGateway !== undefined ? { forceGateway: opts.forceGateway } : {}),
                currentBootId,
              }).pinned)
            : [];
        return {
          ...workspace,
          ...openFlag,
          ...loadedFlag,
          hydrationState,
          ...(unavailableReason !== undefined ? { unavailableReason } : {}),
          ...(Array.isArray(cfgGroup?.projects) ? { members: [...cfgGroup.projects] } : {}),
          ...projectWorkspaceAssignments(cfgGroup),
          ...(pins.length > 0
            ? {
                pinSummary: {
                  total: pins.length,
                  stoppedByOwner: stoppedPins,
                  active: activePins,
                },
              }
            : {}),
          sessionCount: liveManagedNamesCount(workspace.sessions, restorable),
          ...(restorable !== undefined ? { restorable } : {}),
          ...(livePins.length > 0 ? { pinned: livePins } : {}),
        };
      };

      const merged: RightPanelWorkspace[] = [];
      const emittedKeys = new Set<string>();
      for (const { group, key } of localConfiguredEntries) {
        const unsupportedSv = isUnsupportedLayoutGroupVersion(group)
          ? typeof group.schemaVersion === "number"
            ? group.schemaVersion
            : -1
          : undefined;
        const workspace = byKey.get(key) ?? {
          title: group.title,
          groupKey: key,
          ...(isValidUlid(group.id) ? { groupId: group.id } : {}),
          ...(isValidUlid(group.parentGroupId) ? { parentGroupId: group.parentGroupId } : {}),
          isConfiguredGroup: true,
          ...(group.permanent === true ? { permanent: true } : {}),
          ...(typeof group.managerConvId === "string" && group.managerConvId.length > 0 ? { managerConvId: group.managerConvId } : {}),
          ...(group.order !== undefined ? { order: group.order } : {}),
          ...(group.readOnlyReason !== undefined ? { readOnlyReason: group.readOnlyReason } : {}),
          ...(unsupportedSv !== undefined ? { unsupportedSchemaVersion: unsupportedSv } : {}),
          ...(group.open !== undefined ? { open: group.open } : {}),
          sessions: [],
        };
        merged.push(makeWorkspace(workspace, restorableByKey.get(key)));
        emittedKeys.add(key);
        byKey.delete(key);
      }

      // Append any remaining synthetic workspaces (e.g. `view:other`) that have
      // live sessions or restorable rows.
      const extraKeys = new Set<string>([...byKey.keys(), ...restorableByKey.keys()]);
      const sortedExtraKeys = [...extraKeys]
        .filter((k) => !emittedKeys.has(k))
        .sort((a, b) =>
          a === SYNTHETIC_OTHER_GROUP_KEY
            ? 1
            : b === SYNTHETIC_OTHER_GROUP_KEY
              ? -1
              : a.localeCompare(b, "en"),
        );
      for (const k of sortedExtraKeys) {
        const workspace = byKey.get(k) ?? {
          title: k === SYNTHETIC_OTHER_GROUP_KEY ? "other" : k,
          groupKey: k,
          isConfiguredGroup: false,
          sessions: [],
        };
        merged.push(makeWorkspace(workspace, restorableByKey.get(k)));
      }

      // Synthetic `Inactifs` filter view when `layout.inactiveProjects` is configured
      // and no configured `Inactifs` group already exists (`ARCH.md §1 L3.5 & §2`).
      const inactiveProjects = layoutCfg.inactiveProjects ?? [];
      if (
        inactiveProjects.length > 0 &&
        !merged.some((w) => w.groupKey === SYNTHETIC_INACTIFS_GROUP_KEY)
      ) {
        merged.push({
          title: "Inactifs",
          groupKey: SYNTHETIC_INACTIFS_GROUP_KEY,
          isConfiguredGroup: false,
          open: false,
          loaded: true,
          hydrationState: "closed",
          members: [...inactiveProjects],
          sessionCount: 0,
          sessions: [],
        });
      }

      return buildRightPanelSnapshot({
        currentSessionId: opts.currentSessionId,
        groups: withSeats(merged),
        decisions,
        ...(decisionsDegraded.length > 0 ? { decisionsDegraded } : {}),
        ...(trackProj.trackItems.length > 0 || trackResults.length > 0
          ? { trackItems: trackProj.trackItems }
          : {}),
        ...(trackProj.trackDegraded.length > 0
          ? { trackDegraded: trackProj.trackDegraded }
          : {}),
        ...(unattributedDelegatedDegraded ? { unattributedDelegatedDegraded: true } : {}),
        ...(restorableResult.planRefused !== undefined
          ? { restorablePlanRefused: restorableResult.planRefused }
          : {}),
        ...(opts.seenDecisionKeys ? { seenDecisionKeys: opts.seenDecisionKeys } : {}),
        degraded: localDegraded,
        partition,
      });
    };

    const maxAgeMs = layoutCfg.maxAgeHours * 3600 * 1000;
    if (progressive === undefined) {
      // The transcript walk yields: it never holds back a keystroke.
      const scanned =
        opts.scanCache !== undefined
          ? await opts.scanCache.readAsync(nowMs, maxAgeMs, home, opts.scanReader, partition)
          : [];
      const restorableResult = computeRestorable(scanned);
      const snap = assemblePassSnapshot(initialTrackResults, restorableResult, undefined);
      opts.snapshotCache?.set(partition, nowMs, snap);
      return snap;
    }

    // Progressive mode (`ARCH.md §1 L3.2 & L3.3`):
    // - Pass 1 returns immediately with zero cold transcript walk and zero Track calls.
    // - Never mark `loaded: true` with `sessions: []` as a placeholder on an
    //   unhydrated open portfolio whose scan is still pending.
    // - Hydrate the selected/clicked portfolio FIRST (`popNextPriorityGroup`),
    //   scanning ONLY that portfolio's projects on the real FS path, then the
    //   remaining open portfolios, then deferred Track decisions in background.
    const scanWarm =
      opts.scanCache !== undefined &&
      opts.scanCache.isWarm(nowMs, partition, home, maxAgeMs);
    const initialScanned =
      scanWarm && opts.scanCache !== undefined
        ? opts.scanCache.read(
            nowMs,
            maxAgeMs,
            home,
            opts.scanReader ?? discoverSessions,
            partition,
          )
        : [];
    const pass1Restorable = computeRestorable(initialScanned);
    const loadedKeys = new Set<string>();
    if (initialGroupKey !== undefined) {
      const initialCfg = groupConfigByKey.get(initialGroupKey);
      const hasLiveInInitial = liveCandidates.some(
        (c) => portfolioKeyForProject(c.project) === initialGroupKey,
      );
      const hasRestorableInInitial =
        (pass1Restorable.byGroupKey.get(initialGroupKey)?.length ?? 0) > 0;
      const hasNoProjectsToScan = (initialCfg?.projects?.length ?? 0) === 0;
      const canMarkInitialLoaded =
        opts.scanCache === undefined ||
        scanWarm ||
        registryRead.state === "unknown" ||
        hasLiveInInitial ||
        hasRestorableInInitial ||
        hasNoProjectsToScan;
      if (canMarkInitialLoaded) {
        loadedKeys.add(initialGroupKey);
      }
    }
    const pass1Snapshot = assemblePassSnapshot(initialTrackResults, pass1Restorable, loadedKeys);

    const openHydratableKeys = pass1Snapshot.workspaces
      .filter((w) => {
        const isQuarantined =
          w.unsupportedSchemaVersion !== undefined || w.readOnlyReason !== undefined;
        return w.open !== false && !isQuarantined;
      })
      .map((w) => w.groupKey ?? `title:${w.title}`);

    const needsScanHydration = opts.scanCache !== undefined && !scanWarm;
    const pendingHydrateList: string[] = [];
    if (
      initialGroupKey !== undefined &&
      openHydratableKeys.includes(initialGroupKey) &&
      (!loadedKeys.has(initialGroupKey) || needsScanHydration)
    ) {
      pendingHydrateList.push(initialGroupKey);
    }
    for (const k of openHydratableKeys) {
      if (k !== initialGroupKey && (!loadedKeys.has(k) || needsScanHydration)) {
        pendingHydrateList.push(k);
      }
    }
    const hasDeferredTrack = trackSources.length > 0;

    if (pendingHydrateList.length > 0 || hasDeferredTrack) {
      void (async () => {
        const pendingSet = new Set<string>(pendingHydrateList);
        const unsubscribePriority = progressive.subscribePriority?.(() => {
          // Priority changes are consumed at the top of every loop iteration.
        });
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (progressive.isAborted?.()) return;

          const accumulatedScannedByKey = new Map<string, DiscoveredSession>();
          for (const s of initialScanned) {
            accumulatedScannedByKey.set(`${s.tool}\u0000${s.sid}\u0000${s.cwd}`, s);
          }
          let currentRestorable = pass1Restorable;
          let fullScannedPromise: Promise<DiscoveredSession[]> | undefined;
          const useCustomScanReader =
            progressive.scanReaderAsync !== undefined || opts.scanReader !== undefined;
          const accumulatedTrackResults = [...initialTrackResults];

          const pickNextGroup = (): string | undefined => {
            while (progressive.popNextPriorityGroup !== undefined) {
              const prio = progressive.popNextPriorityGroup();
              if (prio === undefined) break;
              if (pendingSet.has(prio)) {
                pendingSet.delete(prio);
                return prio;
              }
            }
            const first = pendingSet.values().next();
            if (first.done) return undefined;
            pendingSet.delete(first.value);
            return first.value;
          };

          while (pendingSet.size > 0) {
            if (progressive.isAborted?.()) return;
            const groupKey = pickNextGroup();
            if (groupKey === undefined) break;

            const cfgGroup = groupConfigByKey.get(groupKey);
            const groupProjects = cfgGroup?.projects ?? [];
            if (allowedTitleProjects !== undefined) {
              for (const p of groupProjects) allowedTitleProjects.add(p);
            }

            if (opts.scanCache !== undefined && needsScanHydration) {
              if (!useCustomScanReader) {
                if (groupProjects.length > 0) {
                  const scoped = await opts.scanCache.readForProjectsAsync(
                    nowMs,
                    maxAgeMs,
                    home,
                    groupProjects,
                    partition,
                    progressive.isAborted,
                  );
                  if (progressive.isAborted?.()) return;
                  for (const s of scoped) {
                    accumulatedScannedByKey.set(
                      `${s.tool}\u0000${s.sid}\u0000${s.cwd}`,
                      s,
                    );
                  }
                  currentRestorable = computeRestorable([...accumulatedScannedByKey.values()]);
                }
              } else {
                fullScannedPromise ??= opts.scanCache.readAsync(
                  nowMs,
                  maxAgeMs,
                  home,
                  progressive.scanReaderAsync ?? opts.scanReader,
                  partition,
                );
                const fullScanned = await fullScannedPromise;
                if (progressive.isAborted?.()) return;
                currentRestorable = computeRestorable(fullScanned);
              }
            }

            loadedKeys.add(groupKey);
            const hydratedSnap = assemblePassSnapshot(
              accumulatedTrackResults,
              currentRestorable,
              loadedKeys,
            );
            opts.snapshotCache?.set(partition, nowMs, hydratedSnap);
            progressive.onPortfolioHydrated(hydratedSnap);
            await new Promise<void>((resolve) => setImmediate(resolve));
          }

          // Deferred Track hydration AFTER portfolio rows are ready (`ARCH.md §1 L3.2`).
          if (!progressive.isAborted?.() && hasDeferredTrack) {
            const hydratedTrackKeys = new Set<string>();
            const orderedTrackGroups = [
              ...(initialGroupKey !== undefined ? [initialGroupKey] : []),
              ...openHydratableKeys.filter((k) => k !== initialGroupKey),
              SYNTHETIC_OTHER_GROUP_KEY,
            ];
            for (const gKey of orderedTrackGroups) {
              if (progressive.isAborted?.()) return;
              if (hydratedTrackKeys.has(gKey)) continue;
              hydratedTrackKeys.add(gKey);
              const sources = trackSources.filter(
                (src) => portfolioKeyForProject(src.project) === gKey,
              );
              if (sources.length === 0) continue;
              const batch = await readTrackBatch(sources);
              if (progressive.isAborted?.()) return;
              accumulatedTrackResults.push(...batch);
              const trackSnap = assemblePassSnapshot(
                accumulatedTrackResults,
                currentRestorable,
                loadedKeys,
              );
              opts.snapshotCache?.set(partition, nowMs, trackSnap);
              progressive.onPortfolioHydrated(trackSnap);
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }
        } finally {
          unsubscribePriority?.();
        }
      })();
    }

    return pass1Snapshot;
  } finally {
    // Always close any native host sockets opened for this snapshot read.
    for (const host of nativeInventory.hosts) {
      host.client?.close();
    }
  }
}

/**
 * Non-blocking ≤ 1 Hz snapshot refresher for `runAttach`:
 * - Rendering and keyboard input NEVER await subprocesses.
 * - Tracks in-memory seen pending decisions when the owner opens the panel.
 * - Serializes/coalesces concurrent refresh calls and discards completions
 *   after `dispose()`.
 */
export class RightPanelSnapshotRefresher {
  readonly #currentSessionId: string | (() => string | undefined) | undefined;
  readonly #load: (seenDecisionKeys: ReadonlySet<string>) => Promise<RightPanelSnapshot>;
  readonly #now: () => number;
  readonly #minIntervalMs: number;
  readonly #maxInFlightMs: number;
  #inFlightSince: number | undefined;
  readonly #onUpdate: ((snapshot: RightPanelSnapshot) => void) | undefined;
  readonly #seenDecisionKeys = new Set<string>();
  #snapshot: RightPanelSnapshot;
  #lastRefreshAt: number | undefined;
  #inFlight: Promise<RightPanelSnapshot> | undefined;
  /** One forced load queued behind the load in flight (see `maybeRefresh`). */
  #forcedAfterInFlight: Promise<RightPanelSnapshot> | undefined;
  #disposed = false;
  #generation = 0;

  constructor(opts: {
    /** A function follows the displayed session of a station across switches. */
    currentSessionId?: string | (() => string | undefined);
    load: (seenDecisionKeys: ReadonlySet<string>) => Promise<RightPanelSnapshot>;
    initialSnapshot: RightPanelSnapshot;
    now: () => number;
    minIntervalMs?: number;
    /**
     * A load still pending after this bound no longer holds back the next
     * refresh (its late result is dropped): a stuck read can never freeze the
     * pane on an old layout or an old session list.
     */
    maxInFlightMs?: number;
    onUpdate?: (snapshot: RightPanelSnapshot) => void;
  }) {
    this.#currentSessionId = opts.currentSessionId;
    this.#load = opts.load;
    this.#snapshot = opts.initialSnapshot;
    this.#now = opts.now;
    this.#minIntervalMs = opts.minIntervalMs ?? 1_000;
    this.#maxInFlightMs = opts.maxInFlightMs ?? 15_000;
    this.#onUpdate = opts.onUpdate;
  }

  getSnapshot(): RightPanelSnapshot {
    return this.#snapshot;
  }

  /** Hold a snapshot shown outside a load (progressive hydration) as the current one. */
  adopt(snapshot: RightPanelSnapshot): void {
    if (!this.#disposed) this.#snapshot = snapshot;
  }

  /** Record all currently-known pending decisions as seen when the panel opens. */
  markCurrentDecisionsSeen(): RightPanelSnapshot {
    for (const d of this.#snapshot.decisions) {
      if (d.outcome !== "deferred") {
        this.#seenDecisionKeys.add(decisionSeenKey(d));
      }
    }
    const currentSessionId =
      typeof this.#currentSessionId === "function"
        ? this.#currentSessionId()
        : this.#currentSessionId;
    this.#snapshot = buildRightPanelSnapshot({
      ...(currentSessionId ? { currentSessionId } : {}),
      groups: this.#snapshot.workspaces,
      decisions: this.#snapshot.decisions,
      ...(this.#snapshot.decisionsDegraded
        ? { decisionsDegraded: this.#snapshot.decisionsDegraded }
        : {}),
      ...(this.#snapshot.trackItems !== undefined
        ? { trackItems: this.#snapshot.trackItems }
        : {}),
      ...(this.#snapshot.trackDegraded
        ? { trackDegraded: this.#snapshot.trackDegraded }
        : {}),
      ...(this.#snapshot.unattributedDelegatedDegraded
        ? { unattributedDelegatedDegraded: true }
        : {}),
      // S2: the station plan refusal survives a seen-marking rebuild.
      ...(this.#snapshot.restorablePlanRefused !== undefined
        ? { restorablePlanRefused: this.#snapshot.restorablePlanRefused }
        : {}),
      seenDecisionKeys: this.#seenDecisionKeys,
      degraded: this.#snapshot.degraded,
      ...(this.#snapshot.cached === true ? { cached: true } : {}),
      ...(this.#snapshot.partition !== undefined ? { partition: this.#snapshot.partition } : {}),
    });
    return this.#snapshot;
  }

  maybeRefresh(force = false): Promise<RightPanelSnapshot> | undefined {
    if (this.#disposed) return undefined;
    const nowMs = this.#now();
    if (
      !force &&
      this.#lastRefreshAt !== undefined &&
      nowMs - this.#lastRefreshAt < this.#minIntervalMs
    ) {
      return undefined;
    }
    if (
      this.#inFlight &&
      this.#inFlightSince !== undefined &&
      nowMs - this.#inFlightSince >= this.#maxInFlightMs
    ) {
      // Abandon the stuck load: the generation bump drops its late result.
      this.#inFlight = undefined;
      this.#forcedAfterInFlight = undefined;
    }
    if (this.#inFlight) {
      if (!force) return this.#inFlight;
      // A forced refresh reads the state as of now: a load that started
      // earlier (before a session ended, say) cannot answer it. One fresh
      // load is queued behind the one in flight and shared by every caller.
      this.#forcedAfterInFlight ??= this.#inFlight.then(() => {
        this.#forcedAfterInFlight = undefined;
        return this.maybeRefresh(true) ?? this.#snapshot;
      });
      return this.#forcedAfterInFlight;
    }
    this.#lastRefreshAt = nowMs;
    this.#inFlightSince = nowMs;
    const gen = ++this.#generation;
    const work = this.#load(new Set(this.#seenDecisionKeys))
      .then((next) => {
        if (this.#disposed || gen !== this.#generation) return this.#snapshot;
        this.#snapshot = next;
        this.#onUpdate?.(next);
        return next;
      })
      .catch(() => this.#snapshot)
      .finally(() => {
        if (this.#inFlight === work) this.#inFlight = undefined;
      });
    this.#inFlight = work;
    return work;
  }

  dispose(): void {
    this.#disposed = true;
    this.#generation += 1;
  }
}

/**
 * `remote restore` — relaunch recent local dev sessions (claude/codex) in their
 * layout, each tab a remote-managed tmux session (durable, live-named).
 *
 * This OWNS the launcher logic in the CLI (discovery + grouping + layout +
 * terminal launch), so `~/bin/resume-dev-sessions` is just `exec remote
 * restore`. SCW sessions and persisted positions come later.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { guardTestStateMove, guardTestStateWrite } from "./test-state-guard.js";
import { readFirstLine, readLastCustomTitle } from "./transcript-read.js";

import {
  launchLayout,
  launchLayoutWithOutcomes,
  launchStationWindow,
  planLayoutLaunch,
  tabCommand,
  type HostViewSnapshot,
  type StationWindowLaunch,
  type TabLaunchOutcome,
} from "./launch-layout.js";
import {
  buildRestorePlan,
  deriveLegacySessionClass,
  dropDualHostIdentities,
  dropRemoteBackedLocals,
  groupSessions,
  groupSessionsWithClassification,
  isRestorableDiscoveredSession,
  managedLiveLookupFromSnapshot,
  mergeDiscovered,
  projectForCwd,
  reconcileRunConvIdsPure,
  registrySessionsPure,
  sessionIdentitySlug,
  summarizeRestoreLedger,
  type ConvIdResolution,
  type DiscoveredSession,
  type LayoutTab,
  type LayoutWindow,
  type LegacySessionEvidence,
  type ManagedLiveLookup,
  type RegistryConflictNote,
  type RemoteTab,
  type RestoreLedgerEntry,
  type RestoreLedgerOutcome,
  type RestoreObservedTotals,
} from "./restore-plan.js";

import {
  getLayoutConfig,
  resolveConfigPath,
  type LayoutConfig,
} from "./config.js";
import { encodeCwd } from "./convsync.js";
import {
  loadRegistry,
  persistReconciledConvIds,
  type RawRow,
  type RegistryEntry,
} from "./registry.js";
import {
  listLocalSessions,
  listLocalSessionsWithDiagnostics,
  slugify,
  type LocalSession,
} from "./tmux.js";
import { listNativeSessions } from "./native-host.js";
import { readBootId } from "./proc-identity.js";
import { applicationForeground } from "./native-terminal/protocol.js";
import { withAttachTerminalRecovery } from "./native-terminal/attach-recovery.js";
import { STATION_STATE_FILE_NAME } from "./native-terminal/station-state.js";
import { humanOutputText, resolveHumanOutputLocale } from "./human-output.js";
import type { RestorePlanResult, RestoreRefusalReason } from "./restore-plan.js";

// Compatibility re-exports: the layout renderer lives in launch-layout.ts and
// the pure restore plan lives in restore-plan.ts (neither has host readers).
export {
  ambiguousLiveSessionNames,
  decideLayoutTab,
  launchLayout,
  launchLayoutWithOutcomes,
  planLayoutLaunch,
  tabCommand,
  type HostViewSnapshot,
  type LaunchLayoutDetailedResult,
  type TabLaunchDecision,
  type TabLaunchOutcome,
} from "./launch-layout.js";
export {
  buildRestorePlan,
  deriveLegacySessionClass,
  dropDualHostIdentities,
  dropRemoteBackedLocals,
  groupSessions,
  groupSessionsWithClassification,
  isRestorableDiscoveredSession,
  managedLiveLookupFromSnapshot,
  mergeDiscovered,
  sessionIdentitySlug,
  summarizeRestoreLedger,
  type ConvIdResolution,
  type DiscoveredSession,
  type LayoutTab,
  type LayoutWindow,
  type LegacySessionEvidence,
  type ManagedLiveLookup,
  type RegistryConflictNote,
  type RemoteTab,
  type RestoreClassificationOutcome,
  type RestoreLedgerEntry,
  type RestoreLedgerOutcome,
  type RestoreObservedTotals,
  type RestorePlanOptions,
  type RestorePlanResult,
  type RestorePlanSnapshot,
  type RestoreRefusalReason,
  type RestoreSessionClassification,
} from "./restore-plan.js";

/** Discover claude + codex sessions under ~/src/* newer than maxAgeMs. */
export function discoverSessions(
  maxAgeMs: number,
  home: string = homedir(),
): DiscoveredSession[] {
  const src = join(home, "src");
  const cutoff = Date.now() - maxAgeMs;
  const out: DiscoveredSession[] = [];

  // --- claude: <home>/.claude/projects/<encode(~/src/<proj>)…>/<sid>.jsonl ---
  const claudeRoot = join(home, ".claude", "projects");
  const claudePrefix = `${encodeCwd(src)}-`;
  if (existsSync(claudeRoot)) {
    for (const dirName of readdirSync(claudeRoot)) {
      if (!dirName.startsWith(claudePrefix)) continue;
      // claude encodes the full cwd as "/"→"-"; the remainder after the
      // ~/src/ prefix IS the project for a direct child of ~/src. Keep it
      // whole (project names contain "-": sent-tech-design-system) and skip
      // anything that isn't an existing ~/src/<project> dir (sub-paths encode
      // ambiguously and the workdir wouldn't exist anyway).
      const encodedProject = dirName.slice(claudePrefix.length);
      const fallbackCwd = join(src, encodedProject);
      const dir = join(claudeRoot, dirName);
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of entries) {
        if (!f.endsWith(".jsonl")) continue;
        const file = join(dir, f);
        const st = safeStat(file);
        if (!st || st.mtimeMs < cutoff) continue;
        // Claude's transcript records its real cwd. Prefer it so a nested job
        // worktree is not collapsed into its repository root by the lossy
        // slash→dash directory encoding. Old transcripts retain the prior
        // direct-child fallback when no cwd is available.
        const meta = transcriptHead(file, st);
        const transcriptCwd = meta?.cwd ?? meta?.payload?.cwd;
        const cwd =
          typeof transcriptCwd === "string" && transcriptCwd.startsWith(`${src}/`)
            ? transcriptCwd
            : fallbackCwd;
        const cst = safeStat(cwd);
        if (!cst || !statSync(cwd).isDirectory()) continue;
        const project = projectForCwd(src, cwd);
        if (!project) continue;
        out.push({
          project,
          mtimeMs: st.mtimeMs,
          tool: "claude",
          sid: f.replace(/\.jsonl$/, ""),
          cwd: join(src, project),
          restoreClass: "unclassified",
        });
      }
    }
  }

  // --- codex: <home>/.codex/sessions/**/rollout-*.jsonl (cwd+id in line 1) ---
  const codexRoot = join(home, ".codex", "sessions");
  if (existsSync(codexRoot)) {
    for (const file of walk(codexRoot)) {
      const base = file.split("/").pop() ?? "";
      if (!base.startsWith("rollout-") || !base.endsWith(".jsonl")) continue;
      const st = safeStat(file);
      if (!st || st.mtimeMs < cutoff) continue;
      const meta = transcriptHead(file, st);
      const cwd: string | undefined = meta?.payload?.cwd;
      const id: string | undefined = meta?.payload?.id;
      if (!cwd || !id || !cwd.startsWith(`${src}/`)) continue;
      const project = projectForCwd(src, cwd);
      if (!project) continue;
      out.push({
        project,
        mtimeMs: st.mtimeMs,
        tool: "codex",
        sid: id,
        cwd,
        restoreClass: "unclassified",
      });
    }
  }

  return out;
}

/**
 * Asynchronous chunked variant of `discoverSessions` for interactive paths:
 * yields briefly every `yieldEvery` files so mouse/keyboard events in the
 * station pane are never delayed by large transcript directories.
 */
export async function discoverSessionsAsync(
  maxAgeMs = 48 * 3600 * 1000,
  home: string = homedir(),
  yieldEvery = 16,
): Promise<DiscoveredSession[]> {
  const src = join(home, "src");
  const cutoff = Date.now() - maxAgeMs;
  const out: DiscoveredSession[] = [];
  let processed = 0;
  const maybeYield = async (): Promise<void> => {
    processed += 1;
    if (processed % yieldEvery === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };

  const claudeRoot = join(home, ".claude", "projects");
  const claudePrefix = `${encodeCwd(src)}-`;
  if (existsSync(claudeRoot)) {
    for (const dirName of readdirSync(claudeRoot)) {
      if (!dirName.startsWith(claudePrefix)) continue;
      const encodedProject = dirName.slice(claudePrefix.length);
      const fallbackCwd = join(src, encodedProject);
      const dir = join(claudeRoot, dirName);
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of entries) {
        if (!f.endsWith(".jsonl")) continue;
        await maybeYield();
        const file = join(dir, f);
        const st = safeStat(file);
        if (!st || st.mtimeMs < cutoff) continue;
        const meta = transcriptHead(file, st);
        const transcriptCwd = meta?.cwd ?? meta?.payload?.cwd;
        const cwd =
          typeof transcriptCwd === "string" && transcriptCwd.startsWith(`${src}/`)
            ? transcriptCwd
            : fallbackCwd;
        const cst = safeStat(cwd);
        if (!cst || !statSync(cwd).isDirectory()) continue;
        const project = projectForCwd(src, cwd);
        if (!project) continue;
        out.push({
          project,
          mtimeMs: st.mtimeMs,
          tool: "claude",
          sid: f.replace(/\.jsonl$/, ""),
          cwd: join(src, project),
          restoreClass: "unclassified",
        });
      }
    }
  }

  const codexRoot = join(home, ".codex", "sessions");
  if (existsSync(codexRoot)) {
    for (const file of walk(codexRoot)) {
      const base = file.split("/").pop() ?? "";
      if (!base.startsWith("rollout-") || !base.endsWith(".jsonl")) continue;
      await maybeYield();
      const st = safeStat(file);
      if (!st || st.mtimeMs < cutoff) continue;
      const meta = transcriptHead(file, st);
      const cwd: string | undefined = meta?.payload?.cwd;
      const id: string | undefined = meta?.payload?.id;
      if (!cwd || !id || !cwd.startsWith(`${src}/`)) continue;
      const project = projectForCwd(src, cwd);
      if (!project) continue;
      out.push({
        project,
        mtimeMs: st.mtimeMs,
        tool: "codex",
        sid: id,
        cwd,
        restoreClass: "unclassified",
      });
    }
  }

  return out;
}

/**
 * Scoped asynchronous transcript discovery for a single portfolio's projects
 * (`ARCH.md §1 L3.3`): stats/reads ONLY the Claude project directories belonging
 * to `allowedProjects` so clicking any portfolio hydrates in <= 1 s without
 * walking unrelated directories in `~/.claude/projects`.
 */
export async function discoverSessionsForProjectsAsync(
  maxAgeMs = 48 * 3600 * 1000,
  home: string = homedir(),
  allowedProjects: ReadonlySet<string>,
  yieldEvery = 16,
  isAborted?: () => boolean,
): Promise<DiscoveredSession[]> {
  if (allowedProjects.size === 0) return [];
  const src = join(home, "src");
  const cutoff = Date.now() - maxAgeMs;
  const out: DiscoveredSession[] = [];
  let processed = 0;
  const maybeYield = async (): Promise<void> => {
    processed += 1;
    if (processed % yieldEvery === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };

  const claudeRoot = join(home, ".claude", "projects");
  const claudePrefix = `${encodeCwd(src)}-`;
  if (existsSync(claudeRoot)) {
    const encodedTargets = new Map<string, string>();
    for (const proj of allowedProjects) {
      encodedTargets.set(`${claudePrefix}${encodeCwd(proj).replace(/^-+/, "")}`, proj);
      // Also match direct encodeCwd(join(src, proj)) verbatim (handles nested paths like `p18-abc/p18-abc`).
      encodedTargets.set(encodeCwd(join(src, proj)), proj);
    }
    let dirNames: string[];
    try {
      dirNames = readdirSync(claudeRoot);
    } catch {
      dirNames = [];
    }
    for (const dirName of dirNames) {
      if (isAborted?.()) return out;
      if (!dirName.startsWith(claudePrefix)) continue;
      let matches = encodedTargets.has(dirName);
      if (!matches) {
        const remainder = dirName.slice(claudePrefix.length);
        for (const proj of allowedProjects) {
          const encProj = encodeCwd(proj).replace(/^-+/, "");
          if (remainder === encProj || remainder.startsWith(`${encProj}-`)) {
            matches = true;
            break;
          }
        }
      }
      if (!matches) continue;
      const encodedProject = dirName.slice(claudePrefix.length);
      const fallbackCwd = join(src, encodedProject);
      const dir = join(claudeRoot, dirName);
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of entries) {
        if (isAborted?.()) return out;
        if (!f.endsWith(".jsonl")) continue;
        await maybeYield();
        const file = join(dir, f);
        const st = safeStat(file);
        if (!st || st.mtimeMs < cutoff) continue;
        const meta = transcriptHead(file, st);
        const transcriptCwd = meta?.cwd ?? meta?.payload?.cwd;
        const cwd =
          typeof transcriptCwd === "string" && transcriptCwd.startsWith(`${src}/`)
            ? transcriptCwd
            : fallbackCwd;
        const cst = safeStat(cwd);
        if (!cst || !statSync(cwd).isDirectory()) continue;
        const project = projectForCwd(src, cwd);
        if (!project || !allowedProjects.has(project)) continue;
        out.push({
          project,
          mtimeMs: st.mtimeMs,
          tool: "claude",
          sid: f.replace(/\.jsonl$/, ""),
          cwd: join(src, project),
          restoreClass: "unclassified",
        });
      }
    }
  }
  return out;
}

/** Snapshot the external evidence once, rather than trusting a registry default. */
export function legacySessionEvidence(
  home: string = homedir(),
  liveTmuxSessions: ReadonlyArray<
    Pick<LocalSession, "name" | "path" | "profile">
  > = listLocalSessions(),
): LegacySessionEvidence {
  return { home, liveTmuxSessions };
}

/** Restore gate: only explicit or externally proven human sessions are restorable. */
export function isHumanFacingSession(
  e: RegistryEntry,
  evidence: LegacySessionEvidence = legacySessionEvidence(),
): boolean {
  return deriveLegacySessionClass(e, evidence) === "human";
}

/**
 * Last `customTitle` recorded in a claude conversation transcript — i.e. the
 * human-facing session name the SessionStart hook could NOT capture (the hook
 * only sees `session_id`). The transcript is
 * `<home>/.claude/projects/<encode(cwd)>/<convId>.jsonl`; each rename appends a
 * `{"type":"custom-title","customTitle":…}` line, so the LAST one wins. This is
 * the durable label→conversation-uuid bridge that lets `restore` join a `run`
 * entry (which recorded the LABEL as its convId) to the `hook` entry that holds
 * the real conversation uuid. Best-effort: undefined when the transcript is
 * absent/unreadable or the conversation was never titled.
 */
export function readConversationCustomTitle(
  home: string,
  cwd: string,
  convId: string,
): string | undefined {
  const file = join(
    home,
    ".claude",
    "projects",
    encodeCwd(cwd),
    `${convId}.jsonl`,
  );
  // Searched from the end on raw bytes and cached per file state: the
  // transcript is never loaded whole (see transcript-read.ts).
  return readLastCustomTitle(file);
}

export function reconcileRunConvIds(
  entries: readonly RegistryEntry[],
  customTitleFor: (cwd: string, convId: string) => string | undefined,
  evidence: LegacySessionEvidence = legacySessionEvidence(),
): ConvIdResolution {
  return reconcileRunConvIdsPure(entries, customTitleFor, evidence);
}

/**
 * THE one host-inventory read of a restore: BOTH inventories captured once,
 * so the plan gate AND the layout render (launchLayout, which has no reader
 * of its own — F3) see the SAME probe state. A failed native inventory read
 * is carried as `known: false` — an UNKNOWN view, never an empty one.
 */
export function captureHostViewSnapshot() {
  const tmux = listLocalSessionsWithDiagnostics();
  const native = (() => {
    try {
      const sessions = listNativeSessions();
      return {
        known: true as const,
        complete: sessions.complete !== false,
        sessions: sessions
          .filter((session) => session.status === "running")
          .map((session) => ({
            name: session.id,
            controlled: session.controlled,
            socketPath: session.socketPath,
            ...applicationForeground(session),
          })),
      };
    } catch {
      return { known: false as const };
    }
  })();
  return {
    tmux: tmux.known
      ? { known: true as const, sessions: tmux.sessions }
      : { known: false as const, ...(tmux.reason !== undefined ? { reason: tmux.reason } : {}) },
    native,
  };
}

export function registrySessions(
  home: string = homedir(),
  entries: RegistryEntry[],
  resolution?: ConvIdResolution,
  evidence: LegacySessionEvidence = legacySessionEvidence(home),
  liveView?: ManagedLiveLookup,
  unreadable: readonly RawRow[] = [],
  // Read once here: without it every row re-reads the kernel boot id.
  currentBootId: string | undefined = readBootId(),
): DiscoveredSession[] {
  return registrySessionsPure(
    home,
    entries,
    resolution,
    evidence,
    liveView,
    unreadable,
    currentBootId,
  ).sessions;
}

function safeStat(p: string): { mtimeMs: number; size: number } | undefined {
  try {
    return statSync(p);
  } catch {
    return undefined;
  }
}

type TranscriptHead = { cwd?: any; payload?: { cwd?: any; id?: any } } | undefined;
const transcriptHeads = new Map<string, { size: number; mtimeMs: number; head: TranscriptHead }>();
const TRANSCRIPT_HEADS_MAX = 32_768;

/** Working directory and id of a transcript's first line, read once per file state. */
function transcriptHead(file: string, st: { mtimeMs: number; size: number }): TranscriptHead {
  const cached = transcriptHeads.get(file);
  if (cached !== undefined && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return cached.head;
  }
  const meta = firstLineJson(file);
  const head: TranscriptHead = meta
    ? { cwd: meta.cwd, payload: { cwd: meta.payload?.cwd, id: meta.payload?.id } }
    : undefined;
  if (transcriptHeads.size >= TRANSCRIPT_HEADS_MAX) transcriptHeads.clear();
  transcriptHeads.set(file, { size: st.size, mtimeMs: st.mtimeMs, head });
  return head;
}

function firstLineJson(file: string): any {
  // Bounded: only the first line is read, never the whole transcript.
  const line = readFirstLine(file);
  if (line === undefined) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function* walk(root: string): Generator<string> {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(root, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

export type RestoreOptions = {
  dryRun?: boolean;
  /** Launch only the group whose title matches (exact or slug-normalized). */
  group?: string;
  /** Pre-resolved SCW tabs (from `remote ls`), used to fill `remote: true` groups. */
  remoteTabs?: RemoteTab[];
  /**
   * When true, open another view for already-visible tmux sessions. Native PTYs
   * remain single-controller: an uncontrolled live PTY is attached exactly once,
   * while a controlled live PTY is reported and skipped even with this flag.
   */
  reattach?: boolean;
  /**
   * Force the llm-mesh gateway posture for sessions launched by this restore.
   * Existing sessions keep their running posture and are only attached, never
   * replaced to apply this override.
   */
  forceGateway?: "gateway" | "direct";
  stderr?: NodeJS.WriteStream;
  /**
   * Hermetic seams (L5 tests): inject the host inventory, registry read, and
   * transcript scan instead of live reads. Absent ⇒ live reads (production).
   */
  hostView?: HostViewSnapshot;
  registryRead?: ReturnType<typeof loadRegistry>;
  scanned?: DiscoveredSession[];
};

export type RestoreResult = {
  windows: LayoutWindow[];
  total: number;
  dropped: number;
  ledger: RestoreLedgerEntry[];
  observedTotals: RestoreObservedTotals;
  exitCode: number;
  registryConflicts: readonly RegistryConflictNote[];
};

function formatCatalogMessage(
  key: string,
  vars: Record<string, string | number>,
): string {
  let msg = humanOutputText(key);
  for (const [k, v] of Object.entries(vars)) {
    msg = msg.split(`{${k}}`).join(String(v));
  }
  return msg;
}

function nonSelectedPrimaryOutcome(
  c: RestorePlanResult["classifications"][number],
): RestoreLedgerOutcome | undefined {
  if (c.outcome === "explicit-overflow") return `excluded:${c.reason}`;
  if (c.outcome === "shared-overflow") return `excluded:${c.reason}`;
  if (c.outcome !== "refused") return undefined;
  switch (c.reason) {
    case "unresolved-conversation":
    case "host-unknown":
      return `deferred:${c.reason}`;
    case "dual-host-ambiguous":
      return `failed:${c.reason}`;
    case "remote-backed":
    case "group-filter":
    case "portfolio-closed":
    case "stopped-by-owner":
      return `excluded:${c.reason}`;
    default:
      return undefined;
  }
}

/** Full restore: discover (local) + inject SCW (remote) -> order -> filter -> launch. */
export function restore(opts: RestoreOptions = {}): RestoreResult {
  const cfg = getLayoutConfig();
  const stderr = opts.stderr ?? process.stderr;
  const remoteTabs = opts.remoteTabs ?? [];
  const home = homedir();
  const registryRead = opts.registryRead ?? loadRegistry();
  if (registryRead.state === "unknown") {
    stderr.write(
      `[h2a] restore refused: the local registry is unreadable (${registryRead.reason}); nothing was launched (fail closed).\n`,
    );
    const ledger: RestoreLedgerEntry[] = [];
    return {
      windows: [],
      total: 0,
      dropped: 0,
      ledger,
      observedTotals: summarizeRestoreLedger(ledger),
      exitCode: 1,
      registryConflicts: [],
    };
  }
  const evidence = legacySessionEvidence(home);
  const scanned = opts.scanned ?? discoverSessions(cfg.maxAgeHours * 3600 * 1000);
  const hostView = opts.hostView ?? captureHostViewSnapshot();
  const titleCache = new Map<string, string | undefined>();
  const customTitleFor = (cwd: string, convId: string): string | undefined => {
    const cacheKey = `${cwd}\u0000${convId}`;
    if (titleCache.has(cacheKey)) return titleCache.get(cacheKey);
    const title = readConversationCustomTitle(home, cwd, convId);
    titleCache.set(cacheKey, title);
    return title;
  };

  const plan = buildRestorePlan(
    {
      home,
      config: cfg,
      registryRead,
      scanned,
      hostView,
      evidence,
      customTitleFor,
      remoteTabs,
    },
    { group: opts.group, currentBootId: readBootId() },
  );

  // Persist the resolved conversation ids back onto the run entries so the state
  // is EMITTED, not re-derived (a transcript scan) on every restore. Skipped on
  // --dry-run so a preview stays side-effect-free.
  if (!opts.dryRun) {
    try {
      persistReconciledConvIds(plan.reconciledConvIdUpdates);
    } catch {
      // best-effort: a persistence hiccup must never break restore
    }
  }

  for (const conflict of plan.registryConflicts) {
    stderr.write(
      `[h2a] ${formatCatalogMessage("restore.conflict.managedName", {
        label: conflict.label,
        managedName: conflict.managedName,
        runId: conflict.runId,
        hookId: conflict.hookId,
      })}\n`,
    );
  }
  for (const skip of plan.unresolvedSkipEntries) {
    stderr.write(
      `[h2a] restore skipped "${skip.label}": no resolved conversation id ` +
        `(convId ${skip.convId ? `"${skip.convId}"` : "missing"} is not a real conversation); ` +
        `attach it live with h2a attach ${slugify(skip.label)}\n`,
    );
  }
  for (const name of plan.ambiguousDualHostNames) {
    stderr.write(
      `[h2a] restore skipped "${name}": recorded on BOTH local hosts (local-tmux AND local-native); ` +
        "clean up the conflicting registry rows before restoring it\n",
    );
  }
  if (plan.remoteBackedCount > 0) {
    stderr.write(
      `[h2a] ${plan.remoteBackedCount} session(s) déjà sur le contrôle distant — pas de relance locale: ${plan.remoteBackedLabels.join(", ")}\n`,
    );
  }

  const { windows, total, dropped } = plan;
  for (const w of windows) {
    stderr.write(`  ${w.title} (${w.tabs.length}):\n`);
    for (const t of w.tabs) {
      const what = t.remoteId
        ? `SCW:${t.remoteId}`
        : `${t.tool} (local) [${t.origin === "registry" ? "registry" : "guess"}]`;
      stderr.write(`    - ${t.label}  ${what}  ${t.cwd}\n`);
    }
  }
  if (dropped > 0 && !opts.group)
    stderr.write(`  (! ${dropped} session(s) ignorée(s), plafond atteint)\n`);

  const launchOpts = {
    ...(opts.reattach ? { reattach: true } : {}),
    ...(opts.forceGateway ? { forceGateway: opts.forceGateway } : {}),
  };

  // ARCH.md §3 L5: with pinned portfolios, the historical `--windows` path
  // opens ZERO per-pin OS windows and creates ZERO tmux sessions. Local pins
  // are redirected to the unique native station (`h2a restore`); this path
  // only defers them visibly. `--dry-run` keeps the exact same plan preview
  // without effect. Pin-less (legacy) layouts keep the historical behavior.
  const l5PinMode = cfg.groups.some((g) => (g.pinned?.length ?? 0) > 0);

  let tabOutcomes: TabLaunchOutcome[] = [];
  if (!opts.dryRun && total > 0 && !l5PinMode) {
    const launched = launchLayoutWithOutcomes(windows, hostView, stderr, launchOpts);
    tabOutcomes = launched.tabOutcomes;
    if (launched.opened > 0) {
      // Auto-record the launched layout (inspect with `remote layout show`).
      try {
        writeLastLayout(windows, opts.group);
      } catch {
        // best-effort: the windows are open regardless
      }
    }
  } else if (!opts.dryRun && total > 0 && l5PinMode) {
    stderr.write(
      `[h2a] --windows: ${String(total)} onglet(s) différé(s) vers la station native unique (L5, 0 fenêtre par épingle, 0 tmux) : lancez \`h2a restore\`\n`,
    );
    const dryPlan = planLayoutLaunch(windows, hostView, launchOpts);
    tabOutcomes = dryPlan.windows.flatMap((w) =>
      w.decisions.map((decision) => ({
        tab: decision.tab,
        decision,
        outcome:
          decision.kind === "attach" || decision.kind === "launch"
            ? ("deferred:l5-native-station" as const)
            : decision.ledgerOutcome,
      })),
    );
  } else if (total > 0) {
    const dryPlan = planLayoutLaunch(windows, hostView, launchOpts);
    for (const warning of dryPlan.warnings) {
      stderr.write(warning);
    }
    tabOutcomes = dryPlan.windows.flatMap((w) =>
      w.decisions.map((decision) => ({
        tab: decision.tab,
        decision,
        outcome:
          decision.kind === "attach" || decision.kind === "launch"
            ? ("deferred:dry-run" as const)
            : decision.ledgerOutcome,
      })),
    );
  }

  const selectedKeyByTab = new Map<LayoutTab, string>();
  for (const c of plan.classifications) {
    if (c.outcome === "selected") selectedKeyByTab.set(c.tab, c.key);
  }
  const ledger: RestoreLedgerEntry[] = tabOutcomes.map((item, idx) => ({
    key:
      selectedKeyByTab.get(item.tab) ??
      (item.tab.remoteId
        ? `remote:${item.tab.remoteId}`
        : `tab:${item.tab.managedName ?? item.tab.label}:${idx}`),
    label: item.tab.label,
    ...(item.tab.managedName !== undefined
      ? { managedName: item.tab.managedName }
      : {}),
    outcome: item.outcome,
  }));

  for (const c of plan.classifications) {
    const outcome = nonSelectedPrimaryOutcome(c);
    if (outcome === undefined) continue;
    const managedName = "session" in c ? c.session?.managedName : undefined;
    ledger.push({
      key: c.key,
      label: c.label,
      ...(managedName !== undefined ? { managedName } : {}),
      outcome,
    });
  }

  const observedTotals = summarizeRestoreLedger(ledger);
  const hasBlockerOrFailure = ledger.some(
    (entry) =>
      entry.outcome.startsWith("failed:") ||
      entry.outcome.startsWith("deferred:"),
  );
  const exitCode = opts.dryRun ? (plan.ok ? 0 : 1) : hasBlockerOrFailure ? 1 : 0;

  return {
    windows,
    total,
    dropped,
    ledger,
    observedTotals,
    exitCode,
    registryConflicts: plan.registryConflicts,
  };
}

// ---------------------------------------------------------------------------
// layout-last.json — auto-recorded snapshot of the last launched layout
// ---------------------------------------------------------------------------

export type LastLayout = {
  at: string;
  group?: string;
  windows: Array<{
    title: string;
    tabs: Array<{ cwd: string; label: string; cmd: string }>;
  }>;
};

export function lastLayoutPath(): string {
  return join(dirname(resolveConfigPath()), "layout-last.json");
}

/** Persist the just-launched layout to <configDir>/layout-last.json (atomic). */
export function writeLastLayout(
  windows: LayoutWindow[],
  group?: string,
): void {
  const data: LastLayout = {
    at: new Date().toISOString(),
    ...(group !== undefined ? { group } : {}),
    windows: windows.map((w) => ({
      title: w.title,
      tabs: w.tabs.map((t) => ({
        cwd: t.cwd,
        label: t.label,
        cmd: tabCommand(t),
      })),
    })),
  };
  const path = lastLayoutPath();
  guardTestStateWrite(dirname(path));
  guardTestStateWrite(path);
  const tmp = `${path}.tmp.${process.pid}`;
  guardTestStateWrite(tmp);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  guardTestStateMove(tmp, path);
  renameSync(tmp, path);
}

/** Read the recorded layout, or undefined when none was launched yet. */
export function readLastLayout(): LastLayout | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lastLayoutPath(), "utf8"));
    if (!parsed || typeof parsed !== "object") return undefined;
    return parsed as LastLayout;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// `h2a restore --station` — the single-terminal station (panel lot S1)
// ---------------------------------------------------------------------------

/** Station state, next to `layout-last.json` (atomic, owner-only, tolerant). */
export function stationStatePath(): string {
  return join(dirname(resolveConfigPath()), STATION_STATE_FILE_NAME);
}

export type RestoreStationRegistryRead =
  | { readonly state: "ok" }
  | { readonly state: "unknown"; readonly reason: string };

/**
 * Internal op entry of the station bridge. Same resolution as the attach
 * launcher of native-host.ts (its helper is private to that module): the
 * sibling `op.js` in dist, or the compiled twin when executing from src.
 */
function stationBridgeEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const sibling = join(here, "native-terminal", "op.js");
  if (existsSync(sibling)) return sibling;
  if (basename(here) === "src") {
    const built = join(dirname(here), "dist", "native-terminal", "op.js");
    if (existsSync(built)) return built;
  }
  return sibling;
}

/** Guard process + bridge, as `h2a attach`: the guard survives a killed bridge. */
function launchStationBridge(args: readonly string[]): number {
  const result = withAttachTerminalRecovery((env) =>
    spawnSync(process.execPath, [stationBridgeEntryPath(), ...args], {
      stdio: "inherit",
      env,
    }),
  );
  return result.status ?? 1;
}

export type RestoreStationOptions = {
  /** The initial tab of the station (a group title, matched by title). */
  group?: string;
  /** List the relaunchable sessions without launching them. */
  lazy?: boolean;
  /** Gateway posture passed to the station plan. */
  forceGateway?: "gateway" | "direct";
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  stderr?: { write(chunk: string): unknown };
  registry?: () => RestoreStationRegistryRead;
  launch?: (args: readonly string[]) => number;
  launchWindow?: (window: StationWindowLaunch) => void;
  env?: NodeJS.ProcessEnv;
  statePath?: string;
  locale?: string;
};

/** Marker set on the environment of a station window (S6): it forbids a second window. */
export const STATION_WINDOW_MARKER = "H2A_STATION_WINDOW";

/**
 * S6 display proof (owner Q-2, option A): a pure environment read, before any
 * launch and without a probe process. A stale variable still relays the
 * launcher error after the fact; cron (no display at all) refuses cleanly.
 */
export function hasGraphicalDisplay(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (env.DISPLAY ?? "") !== "" || (env.WAYLAND_DISPLAY ?? "") !== "";
}

/**
 * S6: the exact station command a new window runs for this caller. It always
 * carries the window marker (a window without a TTY must refuse, never loop),
 * the group quoted with the single-quote rule of `tabCommand`, then `--lazy`,
 * `--gw` or `--no-gw` when they were passed.
 */
export function stationWindowCommand(opts: {
  group?: string;
  lazy?: boolean;
  forceGateway?: "gateway" | "direct";
}): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  let command = `${STATION_WINDOW_MARKER}=1 h2a restore --station`;
  if (opts.group !== undefined) command += ` ${q(opts.group)}`;
  if (opts.lazy === true) command += " --lazy";
  if (opts.forceGateway === "gateway") command += " --gw";
  else if (opts.forceGateway === "direct") command += " --no-gw";
  return command;
}

/**
 * `h2a restore` (S6 default) and `h2a restore --station`: every live native
 * session in this terminal, with the side panel. Without an interactive
 * terminal the station opens in a new terminal window when a display is
 * proven, and otherwise refuses by name with zero effect (no inventory, no
 * plan, no file, no process). Returns the process exit code.
 */
export function restoreStation(opts: RestoreStationOptions = {}): number {
  const stderr = opts.stderr ?? process.stderr;
  const say = (key: string, vars: Record<string, string> = {}): void => {
    const text = humanOutputText(key, opts.locale).replace(
      /\{(\w+)\}/g,
      (match, name: string) => vars[name] ?? match,
    );
    stderr.write(`[h2a] ${text}\n`);
  };
  const env = opts.env ?? process.env;
  const stdinIsTTY = opts.stdinIsTTY ?? process.stdin.isTTY === true;
  const stdoutIsTTY = opts.stdoutIsTTY ?? process.stdout.isTTY === true;
  if (!stdinIsTTY || !stdoutIsTTY) {
    // Inside a station window without a TTY: refuse, never open a second one.
    if ((env[STATION_WINDOW_MARKER] ?? "") !== "") {
      say("station.refusal.notTty");
      return 1;
    }
    if (!hasGraphicalDisplay(env)) {
      const locale = opts.locale ?? resolveHumanOutputLocale(env);
      say("station.refusal.noDisplay", {
        probe:
          locale === "fr"
            ? "DISPLAY et WAYLAND_DISPLAY absents ou vides"
            : "DISPLAY and WAYLAND_DISPLAY unset or empty",
      });
      return 1;
    }
    try {
      (opts.launchWindow ?? launchStationWindow)(
        {
          cwd: process.cwd(),
          title: "h2a",
          command: stationWindowCommand(opts),
        },
        stderr as NodeJS.WriteStream,
      );
    } catch {
      // The launcher already relayed the gnome-terminal error on stderr.
      return 1;
    }
    say("station.notice.windowOpened");
    return 0;
  }
  // ARCH.md §1 L3.2: do NOT scan/parse the registry synchronously in the parent
  // process before spawning the station bridge — the station owns its single
  // local read and degrades fail-closed when unreadable. Keep the injectable
  // `opts.registry` seam for deterministic unit tests.
  if (opts.registry !== undefined) {
    const registryRead = opts.registry();
    if (registryRead.state === "unknown") {
      stderr.write(
        `[h2a] restore refused: the local registry is unreadable (${registryRead.reason}); nothing was launched (fail closed).\n`,
      );
      return 1;
    }
  }
  const bridge: string[] = ["station", "--state-file", opts.statePath ?? stationStatePath()];
  if (opts.group !== undefined) bridge.push("--group", opts.group);
  if (opts.lazy === true) bridge.push("--lazy");
  if (opts.forceGateway !== undefined) bridge.push("--force-gateway", opts.forceGateway);
  return (opts.launch ?? launchStationBridge)(bridge);
}

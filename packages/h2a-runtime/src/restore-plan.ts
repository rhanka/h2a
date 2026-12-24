/**
 * Pure restore plan transformation and per-tab layout decisioning (S0).
 *
 * This module has ZERO host readers, ZERO filesystem I/O, ZERO terminal
 * launchers, and ZERO writers: callers supply a `RestorePlanSnapshot` /
 * `HostViewSnapshot` captured once up-front, and receive deterministic
 * windows, per-session classifications, and per-tab launch decisions.
 */

import {
  isLayoutGroupOpen,
  layoutGroupKey,
  matchLayoutGroupsByQuery,
  syntheticSharedWindowKey,
  type LayoutConfig,
  type LayoutGroup,
} from "./config.js";
import { humanOutputText } from "./human-output.js";
import { isRemoteControlName } from "./launch-config-capture.js";
import {
  applicationForeground,
  UNKNOWN_APPLICATION_FOREGROUND,
  type ApplicationForeground,
} from "./native-terminal/protocol.js";
import {
  canonicalStopSlug,
  isEntryStoppedByOwner,
  isExactConversationId,
  isManagedLocalKind,
  looksLikeConversationUuid,
  resolveManagedHost,
  type ManagedHostProbeResult,
  type RawRow,
  type RegistryEntry,
} from "./registry.js";
import type { SessionClass } from "./session-class.js";
import {
  localSessionName,
  managedSessionCandidates,
  parseManagedSessionName,
  slugify,
  type LocalSession,
} from "./tmux.js";

/**
 * The ONE host inventory snapshot a restore plan runs on: BOTH inventories
 * read once by the caller (restore.ts owns the readers), so the plan gate and
 * the layout render see the SAME state. A failed inventory read is carried as
 * `known: false` — an UNKNOWN view, never an empty one.
 */
export type HostViewSnapshot = {
  readonly tmux:
    | { readonly known: true; readonly sessions: ReadonlyArray<LocalSession> }
    | { readonly known: false; readonly reason?: string };
  readonly native:
    | {
        readonly known: true;
        readonly complete?: boolean;
        /** RUNNING native sessions only, with controller-visibility + optional foreground facets. */
        readonly sessions: ReadonlyArray<
          {
            readonly name: string;
            readonly controlled: boolean | undefined;
            readonly socketPath?: string | undefined;
          } & Partial<ApplicationForeground>
        >;
      }
    | { readonly known: false };
};

export type DiscoveredSession = {
  project: string;
  mtimeMs: number;
  tool: "claude" | "codex" | "agy" | "muse" | "vibe";
  sid: string;
  cwd: string;
  /** "registry" = enrolled live session (reliable); "scan" = mtime guess. */
  origin?: "registry" | "scan";
  /** Preferred tab label (registry entries carry a reliable one). */
  label?: string;
  /** Pinned llm-mesh gateway posture (from an explicit --gw/--no-gw at launch). */
  gatewayMode?: "gateway" | "direct";
  /** Provenance of the gateway pin ("explicit" only; legacy rows omit it). */
  gatewayProvenance?: "explicit";
  bare?: boolean;
  /**
   * Persisted local terminal host of a registry-backed session
   * (isManagedLocalKind). Under tmux abandonment a NON-LIVE session's
   * replacement is created on the NATIVE host either way, but the recorded
   * kind still drives the drain view (live legacy tmux stays attach-only).
   */
  hostKind?: "local-tmux" | "local-native";
  /**
   * Resolver verdict (rule 3), stamped at plan time: `resolveManagedHost`
   * returned `ambiguous` for this exact managed identity — it is recorded on
   * BOTH local hosts and no act may pick one. `dropDualHostIdentities` acts
   * on THIS stamp; nothing downstream re-decides the dual-host rule.
   */
  hostAmbiguous?: boolean;
  /** Registry row id backing this session (registry origin only). */
  registryId?: string;
  /**
   * EXACT managed session name of a registry-backed managed row. Carried so
   * layout rendering acts on the exact identity — it must never re-derive a
   * live target from `slugify(label)` across hosts.
   */
  managedName?: string;
  /**
   * J1 — the row's captured `--remote-control` tri-state: `undefined` = never
   * captured (the legacy default resolution stays untouched), `null` =
   * verified `--no-remote-control` opt-out, a value = verified name.
   */
  remoteControlName?: string | null;
  /**
   * §4.1 attach-live plan: the row is LIVE on its persisted host and its
   * conversation id is unresolved — restore re-enters it by exact managed
   * name only. No resume id exists; a run/replace must never be emitted.
   */
  attachLive?: boolean;
  /**
   * Positive restore marker. Registry entries are explicitly `human`; a raw
   * transcript scan is always `unclassified` because it carries no role/class.
   */
  restoreClass: "human" | "unclassified";
};

export type LayoutTab = {
  cwd: string;
  label: string;
  /** local resume (claude/codex tmux) */
  tool?: string;
  sid?: string;
  /** SCW session attached via `remote attach <id> --exec` */
  remoteId?: string;
  /** discovery provenance, shown as [registry]/[guess] in --dry-run */
  origin?: "registry" | "scan";
  /** Pinned llm-mesh gateway posture; re-emitted as --gw/--no-gw on restore. */
  gatewayMode?: "gateway" | "direct";
  /** Provenance of the gateway pin; only "explicit" pins are re-emitted. */
  gatewayProvenance?: "explicit";
  bare?: boolean;
  /** Persisted local host; drives the drain view + native replacement pin. */
  hostKind?: "local-tmux" | "local-native";
  /** Exact managed session name (registry-backed tabs). */
  managedName?: string;
  /**
   * J1 — captured `--remote-control` name for this tab's row: `undefined` =
   * never captured, `null` = verified opt-out, a value = verified present.
   * Only the opt-out and the pin have to be re-emitted.
   */
  remoteControlName?: string | null;
  /** Attach-only tab for a live managed row without a resolved conversation. */
  attachLive?: boolean;
};

export type LayoutWindow = { title: string; groupKey?: string; tabs: LayoutTab[] };

/** A pre-resolved SCW tab for a remote group (built by the caller from `remote ls`). */
export type RemoteTab = { id: string; label: string; cwd: string };

/** Out-of-registry facts allowed to classify a legacy session as human. */
export type LegacySessionEvidence = {
  readonly home: string;
  readonly liveTmuxSessions: ReadonlyArray<
    Pick<LocalSession, "name" | "path" | "profile">
  >;
  /** A caller that obtained an explicit human confirmation may name its entry. */
  readonly humanConfirmedIds?: ReadonlySet<string>;
};

/**
 * Outcome of reconciling `run` local-tmux entries against the `hook` entries
 * that carry the real conversation id for the SAME live session.
 */
export type ConvIdResolution = {
  /** run entry id → the real conversation id to emit as the resume sid. */
  resolvedSid: Map<string, string>;
  /** run entry ids with NO resolvable conversation id — restore must SKIP these
   *  (never emit a broken `--resume <label>`), noting an attach hint instead. */
  unresolvedRunIds: Set<string>;
  /** conversation ids OWNED by a run entry — the matching hook entry is a dup of
   *  the same conversation and must not ALSO surface as an anonymous tab. */
  claimedConvIds: Set<string>;
  /** exact managed names owned by human managed run entries (D4 read-path join). */
  claimedManagedNames?: Set<string>;
};

export type RegistryConflictNote = {
  readonly managedName: string;
  readonly label: string;
  readonly runId: string;
  readonly hookId: string;
  readonly hookConvId?: string | undefined;
};

export type RestoreLedgerOutcome =
  | "already-active"
  | "attached"
  | "resumed-in-place"
  | "recreated"
  | `excluded:${string}`
  | `deferred:${string}`
  | `failed:${string}`;

export type RestoreLedgerEntry = {
  readonly key: string;
  readonly label: string;
  readonly managedName?: string | undefined;
  readonly outcome: RestoreLedgerOutcome;
};

export type RestoreObservedTotals = {
  readonly total: number;
  readonly alreadyActive: number;
  readonly attached: number;
  readonly resumedInPlace: number;
  readonly recreated: number;
  readonly resumed: number;
  readonly excluded: number;
  readonly deferred: number;
  readonly failed: number;
};

/** Recompute D2 observed totals strictly from the per-session ledger rows. */
export function summarizeRestoreLedger(
  entries: readonly RestoreLedgerEntry[],
): RestoreObservedTotals {
  let alreadyActive = 0;
  let attached = 0;
  let resumedInPlace = 0;
  let recreated = 0;
  let excluded = 0;
  let deferred = 0;
  let failed = 0;
  for (const entry of entries) {
    if (entry.outcome === "already-active") alreadyActive += 1;
    else if (entry.outcome === "attached") attached += 1;
    else if (entry.outcome === "resumed-in-place") resumedInPlace += 1;
    else if (entry.outcome === "recreated") recreated += 1;
    else if (entry.outcome.startsWith("excluded:")) excluded += 1;
    else if (entry.outcome.startsWith("deferred:")) deferred += 1;
    else if (entry.outcome.startsWith("failed:")) failed += 1;
  }
  return {
    total: entries.length,
    alreadyActive,
    attached,
    resumedInPlace,
    recreated,
    resumed: resumedInPlace,
    excluded,
    deferred,
    failed,
  };
}

/**
 * One host-probe lookup consumed by the restore PLAN (attach-live gate).
 * "unknown" is a probe failure — never proof of death.
 */
export type ManagedLiveLookup = (
  kind: "local-tmux" | "local-native",
  names: readonly string[],
) =>
  | { state: "live"; name: string }
  | { state: "dead" }
  | { state: "unknown" };

export type RestoreClassificationOutcome =
  | "selected"
  | "explicit-overflow"
  | "shared-overflow"
  | "refused";

export type RestoreRefusalReason =
  | "registry-unreadable"
  | "delegated"
  | "non-human"
  | "outside-src"
  | "unresolved-conversation"
  | "claimed-by-run-entry"
  | "host-unknown"
  | "duplicate-conversation"
  | "unclassified-scan"
  | "dual-host-ambiguous"
  | "remote-backed"
  | "per-project-scan-cap"
  | "group-filter"
  | "portfolio-closed"
  | "stopped-by-owner";

export type RestoreSessionClassification =
  | {
      readonly outcome: "selected";
      readonly key: string;
      readonly label: string;
      readonly project?: string | undefined;
      readonly windowTitle: string;
      readonly groupKey?: string | undefined;
      readonly tab: LayoutTab;
      readonly session?: DiscoveredSession | undefined;
    }
  | {
      readonly outcome: "explicit-overflow";
      readonly key: string;
      readonly label: string;
      readonly project?: string | undefined;
      readonly groupTitle: string;
      readonly groupKey?: string | undefined;
      readonly reason: "explicit-group-cap";
      readonly tab: LayoutTab;
      readonly session?: DiscoveredSession | undefined;
    }
  | {
      readonly outcome: "shared-overflow";
      readonly key: string;
      readonly label: string;
      readonly project: string;
      readonly reason: "shared-pool-cap";
      readonly tab: LayoutTab;
      readonly session: DiscoveredSession;
    }
  | {
      readonly outcome: "refused";
      readonly key: string;
      readonly label: string;
      readonly project?: string | undefined;
      readonly reason: RestoreRefusalReason;
      readonly detail?: string | undefined;
      readonly groupKey?: string | undefined;
      readonly session?: DiscoveredSession | undefined;
    };

export type RestorePlanSnapshot = {
  readonly home: string;
  readonly config: LayoutConfig;
  readonly registryRead:
    | {
        readonly state: "ok";
        readonly entries: readonly RegistryEntry[];
        readonly unreadable?: readonly RawRow[] | undefined;
      }
    | { readonly state: "unknown"; readonly reason: string };
  readonly scanned: readonly DiscoveredSession[];
  readonly hostView: HostViewSnapshot;
  readonly evidence: LegacySessionEvidence;
  readonly customTitleFor?:
    | ((cwd: string, convId: string) => string | undefined)
    | undefined;
  readonly remoteTabs?: readonly RemoteTab[] | undefined;
};

export type RestorePlanOptions = {
  readonly group?: string | undefined;
  /**
   * Kernel boot id the READER runs under (`readBootId`). A durable
   * `restorePolicy: "manual"` stamp written in a PREVIOUS boot is a
   * restore-plan artifact, not a human decision, so it must not refuse a
   * session the owner never stopped (see `isEntryStoppedByOwner`). Left
   * undefined, the older rule keeps its force — tests that do not model a
   * reboot stay exactly as they were.
   */
  readonly currentBootId?: string | undefined;
};

export type RestorePlanResult = {
  readonly ok: boolean;
  readonly refusalReason?: "registry-unreadable" | undefined;
  readonly refusalDetail?: string | undefined;
  readonly windows: LayoutWindow[];
  readonly total: number;
  readonly dropped: number;
  readonly classifications: RestoreSessionClassification[];
  readonly reconciledConvIdUpdates: ReadonlyMap<string, string>;
  readonly unresolvedSkipEntries: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly convId: string | undefined;
  }>;
  readonly ambiguousDualHostNames: readonly string[];
  readonly remoteBackedLabels: readonly string[];
  readonly remoteBackedCount: number;
  readonly registryConflicts: readonly RegistryConflictNote[];
};

export type TabLaunchDecision =
  | {
      readonly kind: "attach";
      readonly tab: LayoutTab;
      readonly command: string;
      readonly attachSession?: string | undefined;
      readonly remote?: boolean | undefined;
      readonly ledgerOutcome: RestoreLedgerOutcome;
      readonly notice?: undefined;
    }
  | {
      readonly kind: "launch";
      readonly tab: LayoutTab;
      readonly command: string;
      readonly ledgerOutcome: RestoreLedgerOutcome;
      readonly notice?: undefined;
    }
  | {
      readonly kind: "skip-live";
      readonly tab: LayoutTab;
      readonly reason: "already-controlled" | "already-attached";
      readonly ledgerOutcome: RestoreLedgerOutcome;
      readonly staleHost?: boolean | undefined;
      readonly notice?: string | undefined;
    }
  | {
      readonly kind: "defer";
      readonly tab: LayoutTab;
      readonly reason:
        | "needs-inject"
        | "foreground-other"
        | "foreground-unknown"
        | "unresolved-conversation";
      readonly ledgerOutcome: RestoreLedgerOutcome;
      readonly notice?: string | undefined;
    }
  | {
      readonly kind: "refuse";
      readonly tab: LayoutTab;
      readonly reason:
        | "ambiguous-owner"
        | "native-host-unknown"
        | "controller-visibility-unknown"
        | "attach-live-gone"
        | "ambiguous-slug";
      readonly skippedLive?: boolean | undefined;
      readonly ledgerOutcome: RestoreLedgerOutcome;
      readonly staleHost?: boolean | undefined;
      readonly notice?: string | undefined;
    };

export type LayoutLaunchPlanWindow = {
  readonly title: string;
  readonly decisions: TabLaunchDecision[];
  readonly activeTabs: Array<{ tab: LayoutTab; command: string }>;
};

export type LayoutLaunchPlan = {
  readonly warnings: string[];
  readonly windows: LayoutLaunchPlanWindow[];
  readonly skippedLive: string[];
};

export type LayoutLaunchOptions = {
  readonly reattach?: boolean | undefined;
  readonly forceGateway?: ("gateway" | "direct") | undefined;
};

/** Project identity is the whole workspace path below ~/src, never its root. */
export function projectForCwd(src: string, cwd: string): string | undefined {
  const prefix = `${src}/`;
  if (!cwd.startsWith(prefix)) return undefined;
  const project = cwd.slice(prefix.length);
  return project || undefined;
}

export function titleMatches(title: string, query: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  return norm(title) === norm(query);
}

/**
 * Classify a legacy registry record from evidence held outside the registry.
 * Absence is not proof of a human: anything inconclusive is background.
 */
export function deriveLegacySessionClass(
  e: RegistryEntry,
  evidence: LegacySessionEvidence,
): SessionClass {
  if (e.endedAt !== undefined || e.role === "job") return "background";
  if (e.sessionClass !== undefined) return e.sessionClass;
  if (evidence.humanConfirmedIds?.has(e.id)) return "human";
  return "background";
}

export function reconcileRunConvIdsPure(
  entries: readonly RegistryEntry[],
  customTitleFor: (cwd: string, convId: string) => string | undefined,
  evidence: LegacySessionEvidence,
): ConvIdResolution {
  type HookConv = {
    convId: string;
    readonly title: string | undefined;
    lastSeenAt: string;
  };
  const hooksByCwd = new Map<string, HookConv[]>();
  for (const e of entries) {
    if (e.kind !== "local" || e.source !== "hook" || e.tool !== "claude")
      continue;
    if (!looksLikeConversationUuid(e.convId)) continue;
    const list = hooksByCwd.get(e.cwd) ?? [];
    // The title is read on demand, at most once: only a run entry that
    // still needs a label match pays for the transcripts of its cwd.
    const convId = e.convId!;
    const cwd = e.cwd;
    let titleRead = false;
    let titleValue: string | undefined;
    list.push({
      convId,
      get title(): string | undefined {
        if (!titleRead) {
          titleRead = true;
          titleValue = customTitleFor(cwd, convId);
        }
        return titleValue;
      },
      lastSeenAt: e.lastSeenAt,
    });
    hooksByCwd.set(e.cwd, list);
  }

  const resolvedSid = new Map<string, string>();
  const unresolvedRunIds = new Set<string>();
  const claimedConvIds = new Set<string>();
  const claimedManagedNames = new Set<string>();

  for (const r of entries) {
    if (!isManagedLocalKind(r.kind) || r.source !== "run") continue;
    if (deriveLegacySessionClass(r, evidence) !== "human") continue;
    claimedManagedNames.add(r.tmuxSession ?? localSessionName(r.id));
    const hooks = hooksByCwd.get(r.cwd) ?? [];

    if (looksLikeConversationUuid(r.convId)) {
      resolvedSid.set(r.id, r.convId!);
      claimedConvIds.add(r.convId!);
      continue;
    }
    if (r.label !== undefined) {
      const matches = hooks.filter((h) => h.title === r.label);
      if (matches.length > 0) {
        const chosen = matches
          .slice()
          .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))[0]!;
        resolvedSid.set(r.id, chosen.convId);
        claimedConvIds.add(chosen.convId);
        continue;
      }
    }
    if (!r.convId || r.convId === r.label || r.convId === r.id) {
      unresolvedRunIds.add(r.id);
      continue;
    }
    if (r.tool === "claude" && hooks.length > 0) {
      unresolvedRunIds.add(r.id);
      continue;
    }
    resolvedSid.set(r.id, r.convId);
    claimedConvIds.add(r.convId);
  }

  return { resolvedSid, unresolvedRunIds, claimedConvIds, claimedManagedNames };
}

/**
 * Adapt the ONE `HostViewSnapshot` to the plan's ManagedLiveLookup probe
 * surface: every plan decision of one restore reads the same batch snapshot.
 */
export function managedLiveLookupFromSnapshot(
  view: HostViewSnapshot,
): ManagedLiveLookup {
  return (kind, names) => {
    if (kind === "local-native") {
      if (!view.native.known) return { state: "unknown" };
      const running = view.native.sessions;
      if (
        names.some(
          (name) =>
            running.filter((session) => session.name === name).length > 1,
        )
      ) {
        return { state: "unknown" };
      }
      const hit = names.find((name) =>
        running.some((session) => session.name === name),
      );
      return hit !== undefined
        ? { state: "live", name: hit }
        : view.native.complete === false
          ? { state: "unknown" }
          : { state: "dead" };
    }
    if (!view.tmux.known) return { state: "unknown" };
    const sessions = view.tmux.sessions;
    const hit = names.find((name) =>
      sessions.some((session) => session.name === name),
    );
    return hit !== undefined ? { state: "live", name: hit } : { state: "dead" };
  };
}

function managedHostProbes(liveView: ManagedLiveLookup | undefined): {
  native: (name: string) => ManagedHostProbeResult;
  tmux: (name: string) => ManagedHostProbeResult;
} {
  const probe =
    (kind: "local-native" | "local-tmux") =>
    (name: string): ManagedHostProbeResult => {
      if (!liveView) return "unknown";
      const r = liveView(kind, [name]);
      if (r.state === "live") return "live";
      return r.state === "dead" ? "dead" : "unknown";
    };
  return { native: probe("local-native"), tmux: probe("local-tmux") };
}

function discoveredKey(s: DiscoveredSession): string {
  if (s.registryId !== undefined) return `registry:${s.registryId}`;
  return `scan:${s.project}:${s.sid || s.label || String(s.mtimeMs)}`;
}

export function registrySessionsPure(
  home: string,
  entries: readonly RegistryEntry[],
  resolution: ConvIdResolution | undefined,
  evidence: LegacySessionEvidence,
  liveView?: ManagedLiveLookup,
  unreadable: readonly RawRow[] = [],
  currentBootId?: string | undefined,
): {
  sessions: DiscoveredSession[];
  refusals: RestoreSessionClassification[];
} {
  const src = `${home.replace(/\/+$/, "")}/src`;
  const out: DiscoveredSession[] = [];
  const refusals: RestoreSessionClassification[] = [];
  const probes = managedHostProbes(liveView);
  // Rows that can answer a host name, by the three identities
  // `resolveManagedHost` matches on. It still applies its own rules to them:
  // this only spares a walk of the whole registry for every row.
  const rowsByIdentity = new Map<string, number[]>();
  entries.forEach((entry, index) => {
    if (!isManagedLocalKind(entry.kind) || entry.endedAt !== undefined) return;
    for (const identity of new Set([entry.id, entry.label, entry.tmuxSession])) {
      if (identity === undefined) continue;
      const rows = rowsByIdentity.get(identity);
      if (rows === undefined) rowsByIdentity.set(identity, [index]);
      else rows.push(index);
    }
  });
  const registryReadFor = (target: string) => {
    const slug = parseManagedSessionName(target)?.slug;
    const identities = [target, ...managedSessionCandidates(target), ...(slug !== undefined ? [slug] : [])];
    const rows = new Set(identities.flatMap((identity) => rowsByIdentity.get(identity) ?? []));
    return {
      state: "ok" as const,
      entries: [...rows].sort((a, b) => a - b).map((index) => entries[index]!),
      unreadable,
    };
  };
  const stopOpts = currentBootId === undefined ? {} : { currentBootId };

  // Collect owner-stopped exact conversation identities across all rows (`ARCH.md §1 L3.1`).
  // Overrides even P0; never matches a different conversation by homonymous tmuxSession.
  const manualEntryIds = new Set<string>();
  const manualConvIds = new Set<string>();
  const manualManagedNamesWithoutConv = new Set<string>();
  const manualSlugsWithoutConv = new Set<string>();
  for (const e of entries) {
    if (!isEntryStoppedByOwner(e, stopOpts)) continue;
    manualEntryIds.add(e.id);
    const resolved = resolution?.resolvedSid.get(e.id);
    let hasExactConv = false;
    if (isExactConversationId(e.convId, e.label)) {
      manualConvIds.add(e.convId);
      hasExactConv = true;
    }
    if (isExactConversationId(resolved, e.label)) {
      manualConvIds.add(resolved);
      hasExactConv = true;
    }
    if (typeof e.stopIntent?.convId === "string" && e.stopIntent.convId.length > 0) {
      manualConvIds.add(e.stopIntent.convId);
      hasExactConv = true;
    }
    if (!hasExactConv) {
      if (isManagedLocalKind(e.kind)) {
        manualManagedNamesWithoutConv.add(e.tmuxSession ?? localSessionName(e.id));
      } else if (e.tmuxSession) {
        manualManagedNamesWithoutConv.add(e.tmuxSession);
      }
      for (const candidate of [
        e.tmuxSession,
        isManagedLocalKind(e.kind) ? localSessionName(e.id) : undefined,
        isManagedLocalKind(e.kind) ? e.id : undefined,
        e.label,
      ]) {
        const slug = canonicalStopSlug(candidate);
        if (slug !== undefined) manualSlugsWithoutConv.add(slug);
      }
    }
  }
  const isManualStopped = (e: RegistryEntry): boolean => {
    if (isEntryStoppedByOwner(e, stopOpts) || manualEntryIds.has(e.id)) return true;
    const rowConv = isExactConversationId(e.convId, e.label) ? e.convId : undefined;
    const resolved = resolution?.resolvedSid.get(e.id);
    const resolvedConv = isExactConversationId(resolved, e.label) ? resolved : undefined;
    if (rowConv !== undefined && manualConvIds.has(rowConv)) return true;
    if (resolvedConv !== undefined && manualConvIds.has(resolvedConv)) return true;
    // A convId-less owner stop (e.g. `h2a stop remote-k8s` or `h2a stop h2a-k8s`
    // without a resolved convId) blocks matching managed rows across `remote-*`
    // and case variants (`h2a-k8s` vs `h2a-K8s`), whereas stops WITH an exact
    // convId stay strictly scoped to `manualConvIds` and never spill onto a
    // distinct conversation sharing a terminal slug.
    if (manualSlugsWithoutConv.size > 0) {
      for (const candidate of [
        e.tmuxSession,
        isManagedLocalKind(e.kind) ? localSessionName(e.id) : undefined,
        isManagedLocalKind(e.kind) ? e.id : undefined,
        e.label,
      ]) {
        const slug = canonicalStopSlug(candidate);
        if (slug !== undefined && manualSlugsWithoutConv.has(slug)) {
          return true;
        }
      }
    }
    if (rowConv !== undefined || resolvedConv !== undefined) {
      // Exact conversation is known and NOT in manualConvIds: never block by homonymous terminal name.
      return false;
    }
    if (isManagedLocalKind(e.kind)) {
      return manualManagedNamesWithoutConv.has(e.tmuxSession ?? localSessionName(e.id));
    }
    return e.tmuxSession !== undefined && manualManagedNamesWithoutConv.has(e.tmuxSession);
  };

  // Pre-compute surviving managed run names independently of entry order so
  // `[hook, run]` and `[run, hook]` produce the exact same single session.
  const activeRunManagedNames = new Set<string>();
  for (const e of entries) {
    if (!isManagedLocalKind(e.kind) || e.source !== "run") continue;
    if (
      e.delegationOrigin !== undefined ||
      e.delegatorInstance !== undefined ||
      e.delegatorTmuxSession !== undefined ||
      e.parent !== undefined
    ) {
      continue;
    }
    if (isManualStopped(e)) continue;
    if (deriveLegacySessionClass(e, evidence) !== "human") continue;
    const projectMaybe = projectForCwd(src, e.cwd);
    if (!e.cwd.startsWith(`${src}/`) || !projectMaybe) continue;
    if (resolution && resolution.unresolvedRunIds.has(e.id)) {
      const candidates = e.tmuxSession
        ? [e.tmuxSession]
        : managedSessionCandidates(e.id);
      const live = liveView?.(e.kind, candidates);
      if (live === undefined || live.state !== "live") continue;
      activeRunManagedNames.add(live.name);
      continue;
    }
    activeRunManagedNames.add(e.tmuxSession ?? localSessionName(e.id));
  }

  for (const e of entries) {
    const key = `registry:${e.id}`;
    const label = e.label ?? e.id;
    const projectMaybe = projectForCwd(src, e.cwd);

    if (e.kind === "remote") {
      refusals.push({
        outcome: "refused",
        key,
        label,
        ...(projectMaybe !== undefined ? { project: projectMaybe } : {}),
        reason: "remote-backed",
      });
      continue;
    }
    if (
      e.delegationOrigin !== undefined ||
      e.delegatorInstance !== undefined ||
      e.delegatorTmuxSession !== undefined ||
      e.parent !== undefined
    ) {
      refusals.push({
        outcome: "refused",
        key,
        label,
        ...(projectMaybe !== undefined ? { project: projectMaybe } : {}),
        reason: "delegated",
      });
      continue;
    }
    if (deriveLegacySessionClass(e, evidence) !== "human") {
      refusals.push({
        outcome: "refused",
        key,
        label,
        ...(projectMaybe !== undefined ? { project: projectMaybe } : {}),
        reason: "non-human",
      });
      continue;
    }
    if (!e.cwd.startsWith(`${src}/`) || !projectMaybe) {
      refusals.push({
        outcome: "refused",
        key,
        label,
        reason: "outside-src",
      });
      continue;
    }
    if (isManualStopped(e)) {
      refusals.push({
        outcome: "refused",
        key,
        label,
        project: projectMaybe,
        reason: "stopped-by-owner",
      });
      continue;
    }

    let attachLiveName: string | undefined;
    if (
      resolution &&
      isManagedLocalKind(e.kind) &&
      e.source === "run" &&
      resolution.unresolvedRunIds.has(e.id)
    ) {
      const candidates = e.tmuxSession
        ? [e.tmuxSession]
        : managedSessionCandidates(e.id);
      const live = liveView?.(e.kind, candidates);
      if (live === undefined || live.state !== "live") {
        refusals.push({
          outcome: "refused",
          key,
          label,
          project: projectMaybe,
          reason: "unresolved-conversation",
        });
        continue;
      }
      attachLiveName = live.name;
    }

    if (
      e.kind === "local" &&
      e.source === "hook" &&
      ((resolution !== undefined &&
        e.convId !== undefined &&
        resolution.claimedConvIds.has(e.convId)) ||
        (e.tmuxSession !== undefined && activeRunManagedNames.has(e.tmuxSession)))
    ) {
      refusals.push({
        outcome: "refused",
        key,
        label,
        project: projectMaybe,
        reason: "claimed-by-run-entry",
      });
      continue;
    }

    const seen = Date.parse(e.lastSeenAt);
    const sid =
      attachLiveName !== undefined
        ? ""
        : (resolution?.resolvedSid.get(e.id) ?? e.convId ?? "");
    const session: DiscoveredSession = {
      project: projectMaybe,
      mtimeMs: Number.isFinite(seen) ? seen : Date.now(),
      tool: e.tool,
      sid,
      cwd: e.cwd,
      origin: "registry",
      registryId: e.id,
      restoreClass: "human",
    };
    if (e.label !== undefined) session.label = e.label;
    if (e.gatewayMode !== undefined) session.gatewayMode = e.gatewayMode;
    if (e.gatewayProvenance !== undefined)
      session.gatewayProvenance = e.gatewayProvenance;
    if (e.bare !== undefined) session.bare = e.bare;
    // J1 — carry the captured opt-out/name so a restore re-emits it. The
    // tri-state is read from the capture stamp, exactly as the restart path
    // reads it; a row that was never captured carries nothing.
    if (e.launchConfigCapturedAt !== undefined) {
      session.remoteControlName = e.remoteControlName ?? null;
    }

    if (isManagedLocalKind(e.kind)) {
      const hostName = e.tmuxSession ?? localSessionName(e.id);
      const hostRes = resolveManagedHost(
        hostName,
        registryReadFor(hostName),
        probes,
      );
      if (hostRes.state === "unknown") {
        refusals.push({
          outcome: "refused",
          key,
          label,
          project: projectMaybe,
          reason: "host-unknown",
          session,
        });
        continue;
      }
      if (hostRes.state === "recorded" || hostRes.state === "discovered") {
        session.hostKind = hostRes.kind;
        session.managedName = attachLiveName ?? hostRes.name;
      } else if (hostRes.state === "ambiguous") {
        session.hostAmbiguous = true;
        session.hostKind = e.kind;
        session.managedName =
          attachLiveName ?? e.tmuxSession ?? localSessionName(e.id);
      }
    }
    if (attachLiveName !== undefined) session.attachLive = true;
    out.push(session);
  }

  const { merged, duplicates } = mergeDiscoveredDetailed(out, []);
  for (const dup of duplicates) {
    refusals.push({
      outcome: "refused",
      key: discoveredKey(dup),
      label: dup.label ?? dup.project,
      project: dup.project,
      reason: "duplicate-conversation",
      session: dup,
    });
  }
  return { sessions: merged, refusals };
}

function shouldReplaceDiscovered(
  prior: DiscoveredSession,
  candidate: DiscoveredSession,
): boolean {
  if (prior.origin !== "registry" && candidate.origin === "registry") return true;
  if (prior.origin === "registry" && candidate.origin !== "registry") return false;
  if (prior.attachLive !== true && candidate.attachLive === true) return true;
  if (prior.attachLive === true && candidate.attachLive !== true) return false;
  if (prior.hostKind === undefined && candidate.hostKind !== undefined) return true;
  if (prior.hostKind !== undefined && candidate.hostKind === undefined) return false;
  return candidate.mtimeMs > prior.mtimeMs;
}

/**
 * Deduplicate discovered sessions on read in D4 key order:
 * 1) exact managed name (unless dual-host ambiguous, which F4 drops separately),
 * 2) conversation UUID (`sid`),
 * 3) registry id (`registryId`).
 */
export function mergeDiscoveredDetailed(
  registry: readonly DiscoveredSession[],
  scanned: readonly DiscoveredSession[],
): {
  merged: DiscoveredSession[];
  duplicates: DiscoveredSession[];
} {
  const combined = [
    ...registry,
    ...scanned.map((s) => ({ ...s, origin: "scan" as const })),
  ];
  const deduped: Array<DiscoveredSession | undefined> = [];
  const duplicates: DiscoveredSession[] = [];
  const indexByManagedName = new Map<string, number>();
  const indexByResumeId = new Map<string, number>();
  const indexByRegistryId = new Map<string, number>();

  const registerKeys = (session: DiscoveredSession, idx: number): void => {
    if (session.managedName !== undefined && session.hostAmbiguous !== true) {
      indexByManagedName.set(session.managedName, idx);
    }
    if (session.sid.length > 0) {
      indexByResumeId.set(session.sid, idx);
    }
    if (session.registryId !== undefined) {
      indexByRegistryId.set(session.registryId, idx);
    }
  };

  for (const session of combined) {
    const priorIndex =
      (session.managedName !== undefined && session.hostAmbiguous !== true
        ? indexByManagedName.get(session.managedName)
        : undefined) ??
      (session.sid.length > 0 ? indexByResumeId.get(session.sid) : undefined) ??
      (session.registryId !== undefined
        ? indexByRegistryId.get(session.registryId)
        : undefined);

    if (priorIndex === undefined) {
      const idx = deduped.length;
      deduped.push(session);
      registerKeys(session, idx);
      continue;
    }

    const prior = deduped[priorIndex]!;
    if (shouldReplaceDiscovered(prior, session)) {
      duplicates.push(prior);
      deduped[priorIndex] = session;
      registerKeys(session, priorIndex);
    } else {
      duplicates.push(session);
    }
  }
  return {
    merged: deduped.filter((s): s is DiscoveredSession => s !== undefined),
    duplicates,
  };
}

export function mergeDiscovered(
  registry: DiscoveredSession[],
  scanned: DiscoveredSession[],
): DiscoveredSession[] {
  return mergeDiscoveredDetailed(registry, scanned).merged;
}

/** Raw scanner candidates are unclassified by construction and cannot restore. */
export function isRestorableDiscoveredSession(
  session: Pick<DiscoveredSession, "restoreClass">,
): boolean {
  return session.restoreClass === "human";
}

export function sessionIdentitySlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9#]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function dropRemoteBackedLocals(
  locals: DiscoveredSession[],
  remoteTabs: ReadonlyArray<{ label: string }>,
): { kept: DiscoveredSession[]; dropped: DiscoveredSession[] } {
  if (remoteTabs.length === 0) return { kept: locals, dropped: [] };
  const remoteKeys = new Set(
    remoteTabs.map((t) => sessionIdentitySlug(t.label)),
  );
  const kept: DiscoveredSession[] = [];
  const dropped: DiscoveredSession[] = [];
  for (const s of locals) {
    const key = sessionIdentitySlug(s.label ?? s.project);
    if (remoteKeys.has(key)) dropped.push(s);
    else kept.push(s);
  }
  return { kept, dropped };
}

export function dropDualHostIdentities(sessions: DiscoveredSession[]): {
  kept: DiscoveredSession[];
  ambiguousNames: string[];
} {
  const ambiguous = new Set<string>();
  for (const s of sessions) {
    if (s.hostAmbiguous === true && s.managedName !== undefined) {
      ambiguous.add(s.managedName);
    }
  }
  return {
    kept: sessions.filter((s) => s.hostAmbiguous !== true),
    ambiguousNames: [...ambiguous].sort(),
  };
}

function projLatest(arr: DiscoveredSession[]): number {
  return arr.reduce((m, s) => Math.max(m, s.mtimeMs), 0);
}

/**
 * Group discovered sessions into terminal windows per the layout config,
 * returning both the exact legacy `{ windows, dropped }` shape AND a full
 * per-session classification (`selected`, `explicit-overflow`,
 * `shared-overflow`, `refused`).
 */
export function groupSessionsWithClassification(
  sessions: readonly DiscoveredSession[],
  cfg: LayoutConfig,
): {
  windows: LayoutWindow[];
  dropped: number;
  classifications: RestoreSessionClassification[];
} {
  const byProject = new Map<string, DiscoveredSession[]>();
  for (const s of sessions) {
    const arr = byProject.get(s.project) ?? [];
    arr.push(s);
    byProject.set(s.project, arr);
  }

  const classifications: RestoreSessionClassification[] = [];

  type SlotEntry = { session: DiscoveredSession; tab: LayoutTab };
  const slotsFor = (project: string): SlotEntry[] => {
    const cap = cfg.multiSession[project] ?? cfg.multiSessionDefault;
    const limit = cap <= 0 ? Number.POSITIVE_INFINITY : cap;
    const all = (byProject.get(project) ?? [])
      .slice()
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const registryBacked = all.filter((s) => s.origin === "registry");
    const scannedAll = all.filter((s) => s.origin !== "registry");
    const scanned = scannedAll.slice(0, limit);
    for (const droppedScan of scannedAll.slice(limit)) {
      classifications.push({
        outcome: "refused",
        key: discoveredKey(droppedScan),
        label: droppedScan.label ?? droppedScan.project,
        project: droppedScan.project,
        reason: "per-project-scan-cap",
        session: droppedScan,
      });
    }
    const arr = [...registryBacked, ...scanned].sort(
      (a, b) => b.mtimeMs - a.mtimeMs,
    );
    return arr.map((s, i) => {
      const tab: LayoutTab = {
        cwd: s.cwd,
        label: s.label ?? (i === 0 ? s.project : `${s.project}#${i + 1}`),
        tool: s.tool,
        sid: s.sid,
      };
      if (s.origin !== undefined) tab.origin = s.origin;
      if (s.gatewayMode !== undefined) tab.gatewayMode = s.gatewayMode;
      if (s.gatewayProvenance !== undefined)
        tab.gatewayProvenance = s.gatewayProvenance;
      if (s.bare !== undefined) tab.bare = s.bare;
      if (s.hostKind !== undefined) tab.hostKind = s.hostKind;
      if (s.managedName !== undefined) tab.managedName = s.managedName;
      if (s.remoteControlName !== undefined)
        tab.remoteControlName = s.remoteControlName;
      if (s.attachLive !== undefined) tab.attachLive = s.attachLive;
      return { session: s, tab };
    });
  };

  const grouped = new Set<string>();
  const windows: LayoutWindow[] = [];

  for (let groupIdx = 0; groupIdx < cfg.groups.length; groupIdx += 1) {
    const g = cfg.groups[groupIdx]!;
    if (g.remote) continue;
    const gKey = layoutGroupKey(g, groupIdx);
    const isOpen = isLayoutGroupOpen(g);
    if (!isOpen) {
      // ARCH.md §1 L1.2: a closed group retains control over ALL its rows
      // BEFORE per-project scan caps, window caps (`maxPerWindow`), and shared
      // pool assignment — zero windows, zero `explicit-overflow`, zero tokens.
      for (const project of g.projects ?? []) {
        grouped.add(project);
        const allClosed = (byProject.get(project) ?? [])
          .slice()
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        allClosed.forEach((session, i) => {
          classifications.push({
            outcome: "refused",
            key: discoveredKey(session),
            label: session.label ?? (i === 0 ? session.project : `${session.project}#${i + 1}`),
            project: session.project,
            reason: "portfolio-closed",
            detail: g.title,
            groupKey: gKey,
            session,
          });
        });
      }
      continue;
    }

    const tabs: LayoutTab[] = [];
    for (const project of g.projects ?? []) {
      grouped.add(project);
      for (const { session, tab } of slotsFor(project)) {
        if (tabs.length >= cfg.maxPerWindow) {
          classifications.push({
            outcome: "explicit-overflow",
            key: discoveredKey(session),
            label: tab.label,
            project: session.project,
            groupTitle: g.title,
            groupKey: gKey,
            reason: "explicit-group-cap",
            tab,
            session,
          });
          continue;
        }
        tabs.push(tab);
        classifications.push({
          outcome: "selected",
          key: discoveredKey(session),
          label: tab.label,
          project: session.project,
          windowTitle: g.title,
          groupKey: gKey,
          tab,
          session,
        });
      }
    }
    if (tabs.length > 0) windows.push({ title: g.title, groupKey: gKey, tabs });
  }

  const remaining = [...byProject.entries()]
    .filter(([p]) => !grouped.has(p))
    .sort((a, b) => projLatest(b[1]) - projLatest(a[1]))
    .map(([p]) => p);
  const sharedSlots: SlotEntry[] = [];
  for (const project of remaining) sharedSlots.push(...slotsFor(project));

  const shared: LayoutTab[][] = Array.from(
    { length: Math.max(1, cfg.sharedWindows) },
    () => [],
  );
  const maxShared = cfg.sharedWindows * cfg.maxPerWindow;
  let placed = 0;
  for (const { session, tab } of sharedSlots) {
    if (placed >= maxShared) {
      classifications.push({
        outcome: "shared-overflow",
        key: discoveredKey(session),
        label: tab.label,
        project: session.project,
        reason: "shared-pool-cap",
        tab,
        session,
      });
      continue;
    }
    const winIdx = placed % cfg.sharedWindows;
    const sharedKey = syntheticSharedWindowKey(winIdx + 1);
    shared[winIdx]!.push(tab);
    classifications.push({
      outcome: "selected",
      key: discoveredKey(session),
      label: tab.label,
      project: session.project,
      windowTitle: `fenêtre partagée ${winIdx + 1}`,
      groupKey: sharedKey,
      tab,
      session,
    });
    placed++;
  }
  const dropped = sharedSlots.length - placed;
  shared.forEach((tabs, i) => {
    if (tabs.length > 0)
      windows.push({
        title: `fenêtre partagée ${i + 1}`,
        groupKey: syntheticSharedWindowKey(i + 1),
        tabs,
      });
  });

  return { windows, dropped, classifications };
}

export function groupSessions(
  sessions: DiscoveredSession[],
  cfg: LayoutConfig,
): { windows: LayoutWindow[]; dropped: number } {
  const { windows, dropped } = groupSessionsWithClassification(sessions, cfg);
  return { windows, dropped };
}

/**
 * Pure restore plan computed entirely from caller-supplied snapshots.
 * Performs ZERO reads, ZERO writes, and ZERO launches.
 */
export function buildRestorePlan(
  snapshot: RestorePlanSnapshot,
  opts: RestorePlanOptions = {},
): RestorePlanResult {
  if (snapshot.registryRead.state === "unknown") {
    return {
      ok: false,
      refusalReason: "registry-unreadable",
      refusalDetail: snapshot.registryRead.reason,
      windows: [],
      total: 0,
      dropped: 0,
      classifications: [],
      reconciledConvIdUpdates: new Map(),
      unresolvedSkipEntries: [],
      ambiguousDualHostNames: [],
      remoteBackedLabels: [],
      remoteBackedCount: 0,
      registryConflicts: [],
    };
  }

  const cfg = snapshot.config;
  const remoteTabs = snapshot.remoteTabs ?? [];
  const registryEntries = snapshot.registryRead.entries;
  const unreadable = snapshot.registryRead.unreadable ?? [];
  const customTitleFor = snapshot.customTitleFor ?? (() => undefined);

  const resolution = reconcileRunConvIdsPure(
    registryEntries,
    customTitleFor,
    snapshot.evidence,
  );

  const reconciledConvIdUpdates = new Map<string, string>();
  for (const [id, sid] of resolution.resolvedSid) {
    const e = registryEntries.find((x) => x.id === id);
    if (
      e &&
      isManagedLocalKind(e.kind) &&
      e.source === "run" &&
      e.convId !== sid
    ) {
      reconciledConvIdUpdates.set(id, sid);
    }
  }

  const liveView = managedLiveLookupFromSnapshot(snapshot.hostView);
  // A stop posture written in a PREVIOUS boot is not an owner decision (see
  // `isEntryStoppedByOwner`): the caller names the boot it reads under, and
  // every refusal below honours it.
  const stopOpts = opts.currentBootId === undefined ? {} : { currentBootId: opts.currentBootId };
  const { sessions: fromRegistry, refusals: registryRefusals } =
    registrySessionsPure(
      snapshot.home,
      registryEntries,
      resolution,
      snapshot.evidence,
      liveView,
      unreadable,
      opts.currentBootId,
    );

  // ARCH.md §1 L3.1: raw transcript scans must never resurrect a conversation
  // that was durably stopped by the owner (either by exact convId, or by
  // canonical managed slug / non-homedir project cwd for a convId-less stop).
  const stoppedScanConvIds = new Set<string>();
  const stoppedScanSlugsWithoutConv = new Set<string>();
  const stoppedScanCwdsWithoutConv = new Set<string>();
  const activeNonStoppedRunConvIds = new Set<string>();
  // Directories that still host a live, non-stopped run: a convId-less stop
  // recorded elsewhere must not claim a session scanned in one of them (a
  // conductor and its lanes share their project cwd).
  const activeRunCwds = new Set<string>();
  // A row the registry pass refused as `stopped-by-owner` through a convId-less
  // stop (slug spill, e.g. `remote-k8s` blocking `h2a-K8s`) is stopped too: its
  // conversation must not count as an active run that could re-claim the scan.
  const ownerStoppedRegistryIds = new Set(
    registryRefusals
      .filter((r) => r.outcome === "refused" && r.reason === "stopped-by-owner" && r.key.startsWith("registry:"))
      .map((r) => r.key.slice("registry:".length)),
  );
  for (const e of registryEntries) {
    if (!isEntryStoppedByOwner(e, stopOpts) && !ownerStoppedRegistryIds.has(e.id)) {
      if (isManagedLocalKind(e.kind) && e.source === "run" && e.endedAt === undefined) {
        if (isExactConversationId(e.convId, e.label)) {
          activeNonStoppedRunConvIds.add(e.convId);
        }
        const resolved = resolution.resolvedSid.get(e.id);
        if (isExactConversationId(resolved, e.label)) {
          activeNonStoppedRunConvIds.add(resolved);
        }
        if (e.cwd) activeRunCwds.add(e.cwd);
      }
      continue;
    }
    let hasExactConv = false;
    if (isExactConversationId(e.convId, e.label)) {
      stoppedScanConvIds.add(e.convId);
      hasExactConv = true;
    }
    const resolved = resolution.resolvedSid.get(e.id);
    if (isExactConversationId(resolved, e.label)) {
      stoppedScanConvIds.add(resolved);
      hasExactConv = true;
    }
    if (typeof e.stopIntent?.convId === "string" && e.stopIntent.convId.length > 0) {
      stoppedScanConvIds.add(e.stopIntent.convId);
      hasExactConv = true;
    }
    if (!hasExactConv) {
      for (const candidate of [
        e.tmuxSession,
        isManagedLocalKind(e.kind) ? localSessionName(e.id) : undefined,
        isManagedLocalKind(e.kind) ? e.id : undefined,
        e.label,
      ]) {
        const slug = canonicalStopSlug(candidate);
        if (slug !== undefined) stoppedScanSlugsWithoutConv.add(slug);
      }
      if (e.cwd && e.cwd !== snapshot.home) {
        stoppedScanCwdsWithoutConv.add(e.cwd);
      }
    }
  }
  const scannedNotStopped: DiscoveredSession[] = [];
  const scannedStopRefusals: RestoreSessionClassification[] = [];
  for (const s of snapshot.scanned) {
    const exactStopped = Boolean(s.sid && stoppedScanConvIds.has(s.sid));
    const claimedByOtherActiveRun = Boolean(s.sid && activeNonStoppedRunConvIds.has(s.sid));
    const slugMatched = [s.managedName, s.label, s.project].some((cand) => {
      const slug = canonicalStopSlug(cand);
      return slug !== undefined && stoppedScanSlugsWithoutConv.has(slug);
    });
    // A cwd is a PLACE, not a session identity: a conductor and every lane of
    // its project share one, so a single convId-less stop used to brand every
    // session scanned in that directory "arrêt manuel". A cwd match therefore
    // only holds when nothing else is running there.
    const cwdMatched = Boolean(s.cwd && stoppedScanCwdsWithoutConv.has(s.cwd)) &&
      !activeRunCwds.has(s.cwd!);
    const convLessStopped = !claimedByOtherActiveRun && (slugMatched || cwdMatched);
    if (exactStopped || convLessStopped) {
      scannedStopRefusals.push({
        outcome: "refused",
        key: discoveredKey(s),
        label: s.label ?? s.project,
        project: s.project,
        reason: "stopped-by-owner",
        session: s,
      });
    } else {
      scannedNotStopped.push(s);
    }
  }

  const { merged: allDiscovered, duplicates } = mergeDiscoveredDetailed(
    fromRegistry,
    scannedNotStopped,
  );

  const classifications: RestoreSessionClassification[] = [
    ...registryRefusals,
    ...scannedStopRefusals,
  ];
  for (const dup of duplicates) {
    classifications.push({
      outcome: "refused",
      key: discoveredKey(dup),
      label: dup.label ?? dup.project,
      project: dup.project,
      reason: "duplicate-conversation",
      session: dup,
    });
  }

  const attachLiveIds = new Set(
    allDiscovered.flatMap((s) =>
      s.attachLive === true && s.registryId !== undefined
        ? [s.registryId]
        : [],
    ),
  );
  const unresolvedSkipEntries: Array<{
    id: string;
    label: string;
    convId: string | undefined;
  }> = [];
  for (const id of resolution.unresolvedRunIds) {
    if (attachLiveIds.has(id)) continue;
    const e = registryEntries.find((x) => x.id === id);
    if (!e || isEntryStoppedByOwner(e, stopOpts)) continue;
    unresolvedSkipEntries.push({
      id: e.id,
      label: e.label ?? e.id,
      convId: e.convId,
    });
  }

  const preDualLocal: DiscoveredSession[] = [];
  for (const s of allDiscovered) {
    if (isRestorableDiscoveredSession(s)) {
      preDualLocal.push(s);
    } else {
      classifications.push({
        outcome: "refused",
        key: discoveredKey(s),
        label: s.label ?? s.project,
        project: s.project,
        reason: "unclassified-scan",
        session: s,
      });
    }
  }

  const { kept: allLocal, ambiguousNames } =
    dropDualHostIdentities(preDualLocal);
  for (const s of preDualLocal) {
    if (s.hostAmbiguous === true) {
      classifications.push({
        outcome: "refused",
        key: discoveredKey(s),
        label: s.label ?? s.project,
        project: s.project,
        reason: "dual-host-ambiguous",
        session: s,
      });
    }
  }

  // ARCH.md §1 L1.1 & L1.2: select requested OPEN remote groups BEFORE
  // label deduplication (`dropRemoteBackedLocals`) and ranking, using canonical
  // group keys (`id` before `title`). A closed remote group must never evict a
  // local homonym nor produce `explicit-overflow`.
  const matchedConfiguredGroups =
    opts.group !== undefined
      ? matchLayoutGroupsByQuery(cfg.groups, opts.group)
      : undefined;
  const matchedGroupKeySet =
    matchedConfiguredGroups !== undefined
      ? new Set(
          matchedConfiguredGroups.map((mg) => {
            const idx = cfg.groups.indexOf(mg);
            return layoutGroupKey(mg, idx >= 0 ? idx : undefined);
          }),
        )
      : undefined;

  const activeOpenRemoteKeys = new Set<string>();
  const matchingClosedRemoteGroups: Array<{ group: LayoutGroup; key: string }> = [];
  for (let i = 0; i < cfg.groups.length; i += 1) {
    const g = cfg.groups[i]!;
    if (!g.remote) continue;
    const gKey = layoutGroupKey(g, i);
    if (matchedGroupKeySet !== undefined && !matchedGroupKeySet.has(gKey)) continue;
    if (isLayoutGroupOpen(g)) {
      activeOpenRemoteKeys.add(gKey);
    } else {
      matchingClosedRemoteGroups.push({ group: g, key: gKey });
    }
  }
  const effectiveRemoteTabs = activeOpenRemoteKeys.size > 0 ? remoteTabs : [];

  const { kept: sessions, dropped: remoteBacked } = dropRemoteBackedLocals(
    allLocal,
    effectiveRemoteTabs,
  );
  for (const s of remoteBacked) {
    classifications.push({
      outcome: "refused",
      key: discoveredKey(s),
      label: s.label ?? s.project,
      project: s.project,
      reason: "remote-backed",
      session: s,
    });
  }

  const {
    windows: localWindows,
    dropped,
    classifications: groupClassifications,
  } = groupSessionsWithClassification(sessions, cfg);
  classifications.push(...groupClassifications);
  const localByKey = new Map(
    localWindows.map((w) => [w.groupKey ?? `title:${w.title}`, w]),
  );

  const remoteByKey = new Map<string, LayoutWindow>();
  let remoteClassified = false;
  for (let i = 0; i < cfg.groups.length; i += 1) {
    const g = cfg.groups[i]!;
    if (!g.remote) continue;
    const gKey = layoutGroupKey(g, i);
    if (!activeOpenRemoteKeys.has(gKey)) continue;
    const selectedRemote = effectiveRemoteTabs.slice(0, cfg.maxPerWindow);
    const overflowRemote = effectiveRemoteTabs.slice(cfg.maxPerWindow);
    const tabs: LayoutTab[] = selectedRemote.map((t) => ({
      label: t.label,
      cwd: t.cwd,
      remoteId: t.id,
    }));
    if (tabs.length > 0) {
      remoteByKey.set(gKey, { title: g.title, groupKey: gKey, tabs });
    }
    if (!remoteClassified) {
      remoteClassified = true;
      selectedRemote.forEach((t, idx) => {
        classifications.push({
          outcome: "selected",
          key: `remote:${t.id}`,
          label: t.label,
          windowTitle: g.title,
          groupKey: gKey,
          tab: tabs[idx]!,
        });
      });
      for (const t of overflowRemote) {
        classifications.push({
          outcome: "explicit-overflow",
          key: `remote:${t.id}`,
          label: t.label,
          groupTitle: g.title,
          groupKey: gKey,
          reason: "explicit-group-cap",
          tab: { label: t.label, cwd: t.cwd, remoteId: t.id },
        });
      }
    }
  }
  if (!remoteClassified && remoteTabs.length > 0 && matchingClosedRemoteGroups.length > 0) {
    // Closed remote group(s) only: classify EVERY supplied remote tab as
    // `portfolio-closed` BEFORE `maxPerWindow` cap (zero `explicit-overflow`).
    const closedRemote = matchingClosedRemoteGroups[0]!;
    for (const t of remoteTabs) {
      classifications.push({
        outcome: "refused",
        key: `remote:${t.id}`,
        label: t.label,
        reason: "portfolio-closed",
        detail: closedRemote.group.title,
        groupKey: closedRemote.key,
      });
    }
  }

  let windows: LayoutWindow[] = [];
  const emittedKeys = new Set<string>();
  for (let i = 0; i < cfg.groups.length; i += 1) {
    const g = cfg.groups[i]!;
    const gKey = layoutGroupKey(g, i);
    const w = g.remote ? remoteByKey.get(gKey) : localByKey.get(gKey);
    if (w) {
      windows.push(w);
      emittedKeys.add(gKey);
    }
  }
  for (const w of localWindows) {
    const wKey = w.groupKey ?? `title:${w.title}`;
    if (!emittedKeys.has(wKey)) windows.push(w);
  }

  let finalClassifications = classifications;
  if (opts.group) {
    const groupQuery = opts.group;
    const matchesWindow = (w: { title: string; groupKey?: string | undefined }): boolean => {
      if (matchedGroupKeySet && matchedGroupKeySet.size > 0) {
        return w.groupKey !== undefined && matchedGroupKeySet.has(w.groupKey);
      }
      return titleMatches(w.title, groupQuery);
    };
    windows = windows.filter((w) => matchesWindow(w));
    finalClassifications = classifications.map((entry) => {
      if (
        entry.outcome === "selected" &&
        !matchesWindow({ title: entry.windowTitle, groupKey: entry.groupKey })
      ) {
        return {
          outcome: "refused" as const,
          key: entry.key,
          label: entry.label,
          ...(entry.project !== undefined ? { project: entry.project } : {}),
          reason: "group-filter" as const,
          detail: entry.windowTitle,
          ...(entry.groupKey !== undefined ? { groupKey: entry.groupKey } : {}),
          ...(entry.session !== undefined ? { session: entry.session } : {}),
        };
      }
      return entry;
    });
  }

  const total = windows.reduce((n, w) => n + w.tabs.length, 0);

  const attachLiveByManagedName = new Map<string, DiscoveredSession>();
  for (const s of allDiscovered) {
    if (s.attachLive === true && s.managedName !== undefined) {
      attachLiveByManagedName.set(s.managedName, s);
    }
  }
  const registryConflicts: RegistryConflictNote[] = [];
  const seenConflictKeys = new Set<string>();
  for (const e of registryEntries) {
    if (e.kind !== "local" || e.source !== "hook" || !e.tmuxSession) continue;
    const attachSession = attachLiveByManagedName.get(e.tmuxSession);
    if (!attachSession) continue;
    const conflictKey = `${e.tmuxSession}\x00${e.id}`;
    if (seenConflictKeys.has(conflictKey)) continue;
    seenConflictKeys.add(conflictKey);
    registryConflicts.push({
      managedName: e.tmuxSession,
      label: attachSession.label ?? attachSession.registryId ?? e.tmuxSession,
      runId: attachSession.registryId ?? e.tmuxSession,
      hookId: e.id,
      ...(e.convId !== undefined ? { hookConvId: e.convId } : {}),
    });
  }

  return {
    ok: true,
    windows,
    total,
    dropped,
    classifications: finalClassifications,
    reconciledConvIdUpdates,
    unresolvedSkipEntries,
    ambiguousDualHostNames: ambiguousNames,
    remoteBackedLabels: [
      ...new Set(remoteBacked.map((s) => s.label ?? s.project)),
    ],
    remoteBackedCount: remoteBacked.length,
    registryConflicts,
  };
}

/**
 * Tools whose local resume argv is verified. `agy --resume <id>` is verified
 * against `agy --help` (alias for `--conversation`). Fail-closed allowlist:
 * exactly the profiles (and aliases) for which `localResumeArgs` /
 * `resumeArgsFor` produce a non-empty argv; everything else (`gemini`,
 * `mistral`, `opencode`, `shell`, unknown names) is unverified.
 */
export function resumeArgvVerified(tool: string): boolean {
  return (
    tool === "claude" ||
    tool === "claude-code" ||
    tool === "codex" ||
    tool === "muse" ||
    tool === "muse-code" ||
    tool === "agy" ||
    tool === "antigravity" ||
    tool === "vibe" ||
    tool === "mistral-vibe"
  );
}

export type TabRunTokens = Readonly<{
  /** `KEY=VALUE` pins prepended to the environment, one per element. */
  env: readonly string[];
  /** Tokens after the binary, one per element, never a shell string. */
  args: readonly string[];
  cwd: string;
}>;

/**
 * S2 relaunch tokens (plan 09-S2): the token form of `tabCommand` for a DEAD
 * local tab. Nothing for a remote tab, an `attachLive` tab or a tab without
 * `sid` — those are never relaunched by the station. `tabCommand` is
 * untouched: the oracle is token-by-token against its single-quote rule.
 */
export function tabRunInvocation(
  tab: LayoutTab,
  opts: {
    forceGateway?: "gateway" | "direct";
  } = {},
): TabRunTokens | undefined {
  if (tab.remoteId !== undefined || tab.attachLive === true || !tab.sid) {
    return undefined;
  }
  const pinned =
    tab.gatewayMode === "direct"
      ? "direct"
      : tab.gatewayProvenance === "explicit"
        ? tab.gatewayMode
        : undefined;
  const posture = opts.forceGateway ?? pinned;
  const flags: string[] = [];
  if (posture === "gateway") flags.push("--gw");
  else if (posture === "direct") flags.push("--no-gw");
  if (tab.bare === true) flags.push("--bare");
  else if (tab.bare === false) flags.push("--no-bare");
  // J1 — a verified opt-out must stay an opt-out across a restore: without it
  // `run` would re-enable the bridge the row was launched without. A stored
  // name only reaches argv once `isRemoteControlName` admits it: anything else
  // (a row written by hand, a name starting with '-') would be parsed by `run`
  // as an option of its own.
  if (tab.remoteControlName === null) flags.push("--no-remote-control");
  else if (isRemoteControlName(tab.remoteControlName)) {
    flags.push("--remote-control", tab.remoteControlName);
  }
  if (tab.hostKind === "local-tmux") flags.push("--tmux");
  const env: string[] = [];
  if (tab.hostKind === "local-native") env.push("H2A_SESSION_HOST=native");
  return {
    env,
    args: [
      "run",
      tab.tool ?? "shell",
      tab.cwd,
      "--resume",
      tab.sid,
      "--name",
      tab.label,
      ...flags,
    ],
    cwd: tab.cwd,
  };
}

/**
 * Per-tab command for an ABSENT local session: create it via `remote run …
 * --resume …` (which attaches by default). Live sessions are deliberately
 * handled by `launchLayout`, which knows their exact tmux names and whether they
 * have a client attached; it emits `tmux attach -t <exact-name>` and never
 * relaunches them.
 */
export function tabCommand(
  tab: LayoutTab,
  liveSlugs: ReadonlySet<string> = new Set(),
  opts: {
    forceGateway?: "gateway" | "direct";
    /** Exact existing tmux name — attach directly, never replace/relaunch it. */
    attachSession?: string;
  } = {},
): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  if (tab.remoteId) {
    return `h2a attach ${q(tab.remoteId)} --exec`;
  }
  const slug = slugify(tab.label);
  if (tab.attachLive) {
    return `h2a attach ${q(tab.managedName ?? localSessionName(slug))}`;
  }
  const pinned =
    tab.gatewayMode === "direct"
      ? "direct"
      : tab.gatewayProvenance === "explicit"
        ? tab.gatewayMode
        : undefined;
  const posture = opts.forceGateway ?? pinned;
  const gwFlag =
    posture === "gateway" ? " --gw" : posture === "direct" ? " --no-gw" : "";
  const nativePin =
    tab.hostKind === "local-native" ? "H2A_SESSION_HOST=native " : "";
  const tmuxPin = tab.hostKind === "local-tmux" ? " --tmux" : "";
  const bareFlag =
    tab.bare === true ? " --bare" : tab.bare === false ? " --no-bare" : "";
  const runCmd = (extra: string) =>
    `${nativePin}h2a run ${q(tab.tool ?? "shell")} ${q(tab.cwd)} ` +
    (tab.sid ? `--resume ${q(tab.sid)} ` : "") +
    `--name ${q(tab.label)}${gwFlag}${bareFlag}${tmuxPin}${extra}`;
  if (opts.attachSession) {
    return `h2a attach ${q(opts.attachSession)}`;
  }
  if (liveSlugs.has(slug)) {
    return `h2a attach ${q(slug)}`;
  }
  return runCmd("");
}

/** Group collision candidates before restore emits bare-slug attach/resume commands. */
export function ambiguousLiveSessionNames(
  sessions: readonly Pick<LocalSession, "name" | "slug">[],
): Map<string, string[]> {
  const namesBySlug = new Map<string, string[]>();
  for (const session of sessions) {
    const names = namesBySlug.get(session.slug) ?? [];
    names.push(session.name);
    namesBySlug.set(session.slug, names);
  }
  return new Map([...namesBySlug].filter(([, names]) => names.length > 1));
}

type NativeSessionDecisionView = {
  readonly controlled: boolean | undefined;
  readonly foreground: ApplicationForeground;
  readonly hasForegroundFacet: boolean;
};

type LayoutDecisionContext = {
  readonly hostView: HostViewSnapshot;
  readonly tmuxKnown: boolean;
  readonly tmuxReason: string | undefined;
  readonly tmuxSessions: ReadonlyArray<LocalSession>;
  readonly nativeSessionsByName:
    | ReadonlyMap<string, NativeSessionDecisionView>
    | undefined;
  readonly ambiguousNativeNames: ReadonlySet<string>;
  readonly liveSessions: ReadonlyArray<{
    name: string;
    slug: string;
    attached: boolean;
  }>;
  readonly ambiguousLiveNames: ReadonlyMap<string, string[]>;
  readonly includeAttached: boolean;
  readonly tabOpts: { forceGateway?: "gateway" | "direct" };
};

function normalizeNativeForegroundView(
  session: Partial<ApplicationForeground>,
): { foreground: ApplicationForeground; hasForegroundFacet: boolean } {
  const hasForegroundFacet = session.applicationFacet !== undefined;
  if (!hasForegroundFacet) {
    return { foreground: UNKNOWN_APPLICATION_FOREGROUND, hasForegroundFacet: false };
  }
  if (
    session.foregroundRevision !== undefined ||
    session.foregroundProcessGroup !== undefined
  ) {
    return {
      foreground: applicationForeground(session),
      hasForegroundFacet: true,
    };
  }
  const facet = session.applicationFacet;
  const inc = session.applicationIncarnation;
  if ((facet === "cli" || facet === "other") && typeof inc === "string" && inc.length > 0) {
    return {
      foreground: {
        applicationFacet: facet,
        applicationIncarnation: inc,
        foregroundProcessGroup: null,
        foregroundRevision: 0,
      },
      hasForegroundFacet: true,
    };
  }
  if (facet === "shell" && (inc === undefined || inc === null)) {
    return {
      foreground: {
        applicationFacet: "shell",
        applicationIncarnation: null,
        foregroundProcessGroup: null,
        foregroundRevision: 0,
      },
      hasForegroundFacet: true,
    };
  }
  return { foreground: UNKNOWN_APPLICATION_FOREGROUND, hasForegroundFacet: true };
}

function createLayoutDecisionContext(
  hostView: HostViewSnapshot,
  opts: LayoutLaunchOptions = {},
): LayoutDecisionContext {
  const tmuxKnown = hostView.tmux.known;
  const tmuxReason = hostView.tmux.known ? undefined : hostView.tmux.reason;
  const tmuxSessions: ReadonlyArray<LocalSession> = hostView.tmux.known
    ? hostView.tmux.sessions
    : [];
  const nativeSessionsByName:
    | ReadonlyMap<string, NativeSessionDecisionView>
    | undefined = hostView.native.known
    ? new Map(
        hostView.native.sessions.map((session) => [
          session.name,
          {
            controlled: session.controlled,
            ...normalizeNativeForegroundView(session),
          },
        ]),
      )
    : undefined;
  const ambiguousNativeNames = new Set(
    hostView.native.known
      ? hostView.native.sessions
          .filter(
            (session, index, sessions) =>
              sessions.findIndex((other) => other.name === session.name) !==
              index,
          )
          .map((session) => session.name)
      : [],
  );
  const nativeLive: Array<{ name: string; slug: string; attached: boolean }> =
    nativeSessionsByName !== undefined
      ? [...nativeSessionsByName.entries()]
          .filter(
            ([name]) => name.startsWith("h2a-") && !name.endsWith(".h2a"),
          )
          .map(([name, view]) => ({
            name,
            slug: name.slice("h2a-".length),
            attached: view.controlled === true,
          }))
      : [];
  const liveSessions = [
    ...tmuxSessions,
    ...nativeLive.filter(
      (native) => !tmuxSessions.some((s) => s.name === native.name),
    ),
  ];
  const ambiguousLiveNames = ambiguousLiveSessionNames(liveSessions);
  for (const name of ambiguousNativeNames) {
    if (name.startsWith("h2a-"))
      ambiguousLiveNames.set(name.slice(4), [name, name]);
  }
  const includeAttached = opts.reattach === true;
  const tabOpts = opts.forceGateway ? { forceGateway: opts.forceGateway } : {};
  return {
    hostView,
    tmuxKnown,
    tmuxReason,
    tmuxSessions,
    nativeSessionsByName,
    ambiguousNativeNames,
    liveSessions,
    ambiguousLiveNames,
    includeAttached,
    tabOpts,
  };
}

function decideTabWithContext(
  t: LayoutTab,
  ctx: LayoutDecisionContext,
): TabLaunchDecision {
  if (t.remoteId) {
    return {
      kind: "attach",
      tab: t,
      command: tabCommand(t),
      remote: true,
      ledgerOutcome: "attached",
    };
  }
  const slug = slugify(t.label);

  if (t.hostKind === "local-native") {
    const exact = t.managedName ?? `h2a-${slug}`;
    if (ctx.ambiguousNativeNames.has(exact)) {
      return {
        kind: "refuse",
        tab: t,
        reason: "ambiguous-owner",
        ledgerOutcome: "failed:ambiguous-owner",
        notice: `[h2a] restore: ambiguous-owner for "${t.label}"; refusing attach or recreation\n`,
      };
    }
    if (
      ctx.nativeSessionsByName === undefined ||
      (ctx.hostView.native.known &&
        ctx.hostView.native.complete === false &&
        !ctx.nativeSessionsByName.has(exact))
    ) {
      return {
        kind: "refuse",
        tab: t,
        reason: "native-host-unknown",
        ledgerOutcome: "deferred:native-host-unknown",
        notice: `[h2a] restore: native host state UNKNOWN — "${t.label}" neither relaunched nor attached (fail closed)\n`,
      };
    }
    const view = ctx.nativeSessionsByName.get(exact);
    if (view !== undefined) {
      if (view.controlled === undefined) {
        return {
          kind: "refuse",
          tab: t,
          reason: "controller-visibility-unknown",
          ledgerOutcome: "deferred:stale-host",
          staleHost: true,
        };
      }
      if (view.controlled === true) {
        const facet = view.foreground.applicationFacet;
        if (facet === "shell") {
          if (!t.attachLive && Boolean(t.sid)) {
            return {
              kind: "defer",
              tab: t,
              reason: "needs-inject",
              ledgerOutcome: "deferred:needs-inject",
            };
          }
          return {
            kind: "defer",
            tab: t,
            reason: "unresolved-conversation",
            ledgerOutcome: "deferred:unresolved-conversation",
          };
        }
        if (facet === "other") {
          return {
            kind: "defer",
            tab: t,
            reason: "foreground-other",
            ledgerOutcome: "deferred:foreground-other",
          };
        }
        const staleHost = facet === "unknown" && !view.hasForegroundFacet;
        return {
          kind: "skip-live",
          tab: t,
          reason: "already-controlled",
          ledgerOutcome:
            facet === "cli"
              ? "already-active"
              : staleHost
                ? "deferred:stale-host"
                : "deferred:foreground-unknown",
          ...(staleHost ? { staleHost: true } : {}),
          ...(ctx.includeAttached
            ? {
                notice: `[h2a] restore: "${t.label}" is already controlled in a terminal; not opening a second controller\n`,
              }
            : {}),
        };
      }
      return {
        kind: "attach",
        tab: t,
        attachSession: exact,
        command: tabCommand(t, new Set([slug]), { attachSession: exact }),
        ledgerOutcome: "attached",
      };
    }
    if (t.attachLive) {
      return {
        kind: "refuse",
        tab: t,
        reason: "attach-live-gone",
        ledgerOutcome: "failed:attach-live-gone",
        notice: `[h2a] restore: "${t.label}" was live at plan time but is gone; no resolved conversation exists to relaunch it\n`,
      };
    }
    return {
      kind: "launch",
      tab: t,
      command: tabCommand(t, new Set(), ctx.tabOpts),
      ledgerOutcome: "recreated",
    };
  }

  if (t.hostKind === "local-tmux") {
    const exact = t.managedName ?? `h2a-${slug}`;
    if (!ctx.tmuxKnown) {
      return {
        kind: "attach",
        tab: t,
        attachSession: exact,
        command: tabCommand(t, new Set([slug]), { attachSession: exact }),
        ledgerOutcome: "attached",
      };
    }
    const liveTmux = ctx.tmuxSessions.find((session) => session.name === exact);
    if (liveTmux) {
      if (!ctx.includeAttached && liveTmux.attached) {
        return {
          kind: "skip-live",
          tab: t,
          reason: "already-attached",
          ledgerOutcome: "already-active",
        };
      }
      return {
        kind: "attach",
        tab: t,
        attachSession: exact,
        command: tabCommand(t, new Set([slug]), { attachSession: exact }),
        ledgerOutcome: "attached",
      };
    }
    if (t.attachLive) {
      return {
        kind: "refuse",
        tab: t,
        reason: "attach-live-gone",
        ledgerOutcome: "failed:attach-live-gone",
        notice: `[h2a] restore: "${t.label}" was live at plan time but is gone; no resolved conversation exists to relaunch it\n`,
      };
    }
    return {
      kind: "launch",
      tab: t,
      command: tabCommand(t, new Set(), ctx.tabOpts),
      ledgerOutcome: "recreated",
    };
  }

  // Legacy tabs without a recorded host: slug-union view (scan).
  if (!ctx.tmuxKnown) {
    const exact = `h2a-${slug}`;
    return {
      kind: "attach",
      tab: t,
      attachSession: exact,
      command: tabCommand(t, new Set([slug]), { attachSession: exact }),
      ledgerOutcome: "attached",
    };
  }
  const names = ctx.ambiguousLiveNames.get(slug);
  if (names) {
    const sorted = [...names].sort();
    return {
      kind: "refuse",
      tab: t,
      reason: "ambiguous-slug",
      skippedLive: true,
      ledgerOutcome: "failed:ambiguous-slug",
      notice:
        `[h2a] restore skipped "${t.label}": local session slug is ambiguous (${sorted.join(", ")}); ` +
        `attach explicitly with h2a attach ${sorted[0]} or h2a attach ${sorted[1]}\n`,
    };
  }
  const liveSession = ctx.liveSessions.find((session) => session.slug === slug);
  if (liveSession && !ctx.includeAttached && liveSession.attached) {
    return {
      kind: "skip-live",
      tab: t,
      reason: "already-attached",
      ledgerOutcome: "already-active",
    };
  }
  if (
    !liveSession &&
    (ctx.nativeSessionsByName === undefined ||
      (ctx.hostView.native.known && ctx.hostView.native.complete === false))
  ) {
    return {
      kind: "refuse",
      tab: t,
      reason: "native-host-unknown",
      ledgerOutcome: "deferred:native-host-unknown",
      notice: `[h2a] restore: native host state UNKNOWN — "${t.label}" not launched (fail closed)\n`,
    };
  }
  if (liveSession) {
    return {
      kind: "attach",
      tab: t,
      attachSession: liveSession.name,
      command: tabCommand(t, new Set([slug]), {
        attachSession: liveSession.name,
      }),
      ledgerOutcome: "attached",
    };
  }
  return {
    kind: "launch",
    tab: t,
    command: tabCommand(t, new Set(), ctx.tabOpts),
    ledgerOutcome: "recreated",
  };
}

/** Pure per-tab launch/attach/skip/refuse decision from one `HostViewSnapshot`. */
export function decideLayoutTab(
  tab: LayoutTab,
  hostView: HostViewSnapshot,
  opts: LayoutLaunchOptions = {},
): TabLaunchDecision {
  const ctx = createLayoutDecisionContext(hostView, opts);
  return decideTabWithContext(tab, ctx);
}

/** Pure per-window launch plan extracted from `launchLayout`. */
export function planLayoutLaunch(
  windows: readonly LayoutWindow[],
  hostView: HostViewSnapshot,
  opts: LayoutLaunchOptions = {},
): LayoutLaunchPlan {
  const ctx = createLayoutDecisionContext(hostView, opts);
  const warnings: string[] = [];
  if (!ctx.tmuxKnown) {
    warnings.push(
      `[h2a] legacy tmux view state unavailable${ctx.tmuxReason ? ` (${ctx.tmuxReason})` : ""}; ` +
        "opening attach tabs rather than relaunching local sessions\n",
    );
  }
  const skippedLive: string[] = [];
  const plannedWindows: LayoutLaunchPlanWindow[] = [];
  let sawStaleHost = false;

  for (const win of windows) {
    const decisions: TabLaunchDecision[] = [];
    const activeTabs: Array<{ tab: LayoutTab; command: string }> = [];
    for (const t of win.tabs) {
      const decision = decideTabWithContext(t, ctx);
      decisions.push(decision);
      if (
        (decision.kind === "skip-live" || decision.kind === "refuse") &&
        decision.staleHost === true
      ) {
        sawStaleHost = true;
      }
      if (decision.kind === "attach" || decision.kind === "launch") {
        activeTabs.push({ tab: t, command: decision.command });
      } else if (
        decision.kind === "skip-live" ||
        (decision.kind === "refuse" && decision.skippedLive === true)
      ) {
        skippedLive.push(t.label);
      }
    }
    plannedWindows.push({ title: win.title, decisions, activeTabs });
  }

  if (sawStaleHost) {
    warnings.push(`[h2a] restore: ${humanOutputText("restore.blocker.staleHost")}\n`);
  }

  return { warnings, windows: plannedWindows, skippedLive };
}

import { randomBytes } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { acquireFileLock, releaseFileLock } from "./file-lock.js";
import { guardTestStateMove, guardTestStateWrite } from "./test-state-guard.js";
import { homedir } from "node:os";

import type { SessionTarget } from "./protocol-local.js";
import type {
  SentropicFederationDeclaration,
  SentropicUserConfig,
} from "@sentropic/cluster-mesh/workstation/enrolment-client";

export type { SentropicFederationDeclaration, SentropicUserConfig };

/**
 * How the CLI reaches the control-plane when the configured URL is not directly
 * routable (no public ingress). When set, the CLI brings this tunnel up on
 * demand (kubectl port-forward) at connect/attach/ls/migrate time — so the user
 * never manages a port-forward by hand.
 */
export type TunnelConfig = {
  /** kubeconfig path (a leading ~ is expanded); defaults to kubectl's default. */
  kubeconfig?: string;
  namespace: string;
  service: string;
  localPort: number;
  remotePort: number;
};

/** Dock side of the station/attach panel (`ARCH.md §2`, default `"left"`). */
export type PanelSide = "left" | "right";

export const DEFAULT_PANEL_SIDE: PanelSide = "left";

/** Exact local pinned conversation entry (`ARCH.md §2`: `LocalPin`). */
export type LocalPin = {
  convId: string;
  label: string;
  role?: string;
  profile?: string;
};

/**
 * A named terminal window in `remote restore`. A LOCAL group lists `projects`
 * (resumed as local native/tmux sessions) and optional `pinned` conversations.
 * A REMOTE group (`remote: true`) has its tabs filled from the SCW
 * control-plane's live sessions (attached via `--exec`).
 */
export type H2aGroupMember = {
  tenantId: string;
  workspaceId: string;
  home: boolean;
  status: "active" | "inactive";
};

export type H2aGroupManager = {
  tenantId: string;
  agentRef: string;
  roleRef: string;
  profileRef?: string;
  assignmentRef: string;
  targetWorkspaceId: string | null;
  pinned: boolean;
  restoreTarget?: {
    workspaceId: string;
    scopeRef: string;
  };
};

export type LayoutGroup = {
  title: string;
  id?: string;
  /** Parent group ULID for display in the native pane. */
  parentGroupId?: string;
  projects?: string[];
  remote?: boolean;
  /** Portfolio state (`true`/absent = open, `false` = closed). */
  open?: boolean;
  permanent?: boolean;
  /** Display order within configured portfolios (`uint`, `ARCH.md §2` / `§3`). */
  order?: number | undefined;
  /** Exact local pinned conversations (`ARCH.md §2`). Absent means no pins. */
  pinned?: LocalPin[];
  managerConvId?: string;
  /** Optional v1 portfolio members (`ARCH.md §2`). */
  members?: H2aGroupMember[];
  /** Optional v1 portfolio managers & role bindings (`ARCH.md §2`). */
  managers?: H2aGroupManager[];
  supervisorAssignmentRef?: string;
  /** Schema version (`1` for PaneV1; absent for unversioned groups). */
  schemaVersion?: number;
  /** Non-empty when validation refuses mutations on this group (`ARCH.md §2`). */
  readOnlyReason?: string;
};

const PORTFOLIO_CODE_PREFIX_RE = /^P\d+\s*·\s*/u;

/**
 * Strip legacy `P<n> · ` display code prefixes without altering prefixless titles
 * or bare codes without a separator (`"P0"`, `ARCH.md §3`).
 */
export function formatPortfolioDisplayTitle(rawTitle: string): string {
  const stripped = rawTitle.replace(PORTFOLIO_CODE_PREFIX_RE, "").trim();
  return stripped.length > 0 ? stripped : rawTitle.trim();
}

export type SortablePortfolio = {
  id?: string | undefined;
  groupId?: string | undefined;
  permanent?: boolean | undefined;
  readOnlyReason?: string | undefined;
  order?: number | undefined;
};

function validPortfolioOrder(order: unknown): number | undefined {
  return typeof order === "number" && Number.isInteger(order) && order >= 0
    ? order
    : undefined;
}

/**
 * Order configured portfolios deterministically (`ARCH.md §2` / `§3`):
 * recognized permanent group first, then ascending `order`, then `id` (when both
 * carry `order`), preserving original array order when `order` is absent.
 */
export function sortLayoutGroups<T extends SortablePortfolio>(groups: readonly T[]): T[] {
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => {
      const aPerm = a.group.permanent === true && !a.group.readOnlyReason ? 0 : 1;
      const bPerm = b.group.permanent === true && !b.group.readOnlyReason ? 0 : 1;
      if (aPerm !== bPerm) return aPerm - bPerm;
      const aOrder = validPortfolioOrder(a.group.order);
      const bOrder = validPortfolioOrder(b.group.order);
      if (aOrder !== undefined && bOrder !== undefined) {
        if (aOrder !== bOrder) return aOrder - bOrder;
        const aId = a.group.id ?? a.group.groupId ?? "";
        const bId = b.group.id ?? b.group.groupId ?? "";
        if (aId !== bId) return aId < bId ? -1 : 1;
        return a.index - b.index;
      }
      if (aOrder !== undefined) return -1;
      if (bOrder !== undefined) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.group);
}

/** Return true when a portfolio group is open (`open !== false`, backward-compatible default). */
export function isLayoutGroupOpen(group: Pick<LayoutGroup, "open"> | undefined): boolean {
  return group?.open !== false;
}

/** Return true when a group carries a `schemaVersion` other than v1 (`ARCH.md §2`). */
export function isUnsupportedLayoutGroupVersion(group: unknown): boolean {
  if (!group || typeof group !== "object") return false;
  const sv = (group as { schemaVersion?: unknown }).schemaVersion;
  return sv !== undefined && sv !== 1;
}

/** Crockford Base32 ULID starting with 0–7 (`ARCH.md §2`, `CONTRACT-portfolio.v1.schema.json`). */
export const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const REF_RE = /^\S+$/;
const LABEL_RE = /\S/;

/** Separate namespace for synthetic view keys (`ARCH.md §2`). */
export const SYNTHETIC_OTHER_GROUP_KEY = "view:other";

export function syntheticSharedWindowKey(index1Based: number): string {
  return `view:shared:${index1Based}`;
}

export function isValidUlid(value: unknown): value is string {
  return typeof value === "string" && ULID_RE.test(value);
}

export function isRealLayoutGroupKey(key: string | undefined): boolean {
  return typeof key === "string" && (key.startsWith("id:") || key.startsWith("title:"));
}

/**
 * Canonical group key shared across actions, restore plan, launch queues,
 * panel snapshots, and remembered station state (`ARCH.md §1 L1.1`, `§2`).
 * - Valid ULID `id` → `id:<ULID>`
 * - Present but malformed `id` → `invalid-id:<fallback>` (rejected for effects)
 * - Omitted `id` → `title:<Title>` (namespaced legacy title)
 */
export function layoutGroupKey(
  group: Pick<LayoutGroup, "id" | "title">,
  fallbackIndex?: number,
): string {
  if (isValidUlid(group.id)) return `id:${group.id}`;
  if (group.id !== undefined) {
    return `invalid-id:${fallbackIndex !== undefined ? fallbackIndex : group.title}`;
  }
  return `title:${group.title}`;
}

/**
 * Normalize a group title for loose CLI query matching (mirrors `restore-plan.ts:titleMatches`).
 */
function normalizeGroupTitleForQuery(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Resolve a CLI/API group query (`id:<ULID>`, `title:<Title>`, bare `<ULID>`,
 * or bare title shortcut) against a list of layout groups:
 * - Resolves an `id` BEFORE a title shortcut (`ARCH.md §2`).
 * - Rejects malformed explicit IDs (`id:<bad>` or group carrying malformed `id`).
 */
export function matchLayoutGroupsByQuery(
  groups: readonly LayoutGroup[],
  query: string,
): LayoutGroup[] {
  if (query.startsWith("view:") || query.startsWith("invalid-id:")) {
    return [];
  }
  if (query.startsWith("id:")) {
    const rawId = query.slice(3);
    if (!isValidUlid(rawId)) return [];
    return groups.filter((g) => g.id === rawId);
  }
  if (query.startsWith("title:")) {
    const rawTitle = query.slice(6);
    return groups.filter((g) => g.title === rawTitle);
  }
  const byId = groups.filter((g) => g.id === query);
  if (byId.length > 0) {
    return isValidUlid(query) ? byId : [];
  }
  const byExactTitle = groups.filter((g) => g.title === query);
  if (byExactTitle.length > 0) {
    return byExactTitle;
  }
  const normQuery = normalizeGroupTitleForQuery(query);
  if (!normQuery) return [];
  return groups.filter((g) => normalizeGroupTitleForQuery(g.title) === normQuery);
}

/**
 * Status returned by `setLayoutGroupOpen` (`ARCH.md §1 L1.1`):
 * `"saved"` (« enregistré »), `"not-found"` (« introuvable »),
 * `"ambiguous"` (« ambigu »), `"permanent"` (« permanent »),
 * or `"error"` (erreur de validation ou d'écriture).
 */
export type SetLayoutGroupOpenStatus =
  | "saved"
  | "not-found"
  | "ambiguous"
  | "permanent"
  | "error";

export type SetLayoutGroupOpenResult = Readonly<{
  ok: boolean;
  status: SetLayoutGroupOpenStatus;
  found: boolean;
  changed: boolean;
  groupKey?: string;
  group?: LayoutGroup;
  reason?: string;
  matches?: readonly string[];
}>;

/**
 * Parse `layout.panelSide` per `ARCH.md §2`: `"right"` when explicitly set,
 * otherwise `"left"` (default).
 */
export function parsePanelSide(raw: unknown): PanelSide {
  return raw === "right" ? "right" : DEFAULT_PANEL_SIDE;
}

/** Resolve the effective panel side from a loaded config (`"left"` default). */
export function resolvePanelSide(config?: Pick<RemoteCliConfig, "layout">): PanelSide {
  return parsePanelSide(config?.layout?.panelSide);
}

/**
 * Parse an explicit `group.pinned` array (`ARCH.md §2`). Returns `undefined`
 * when the field is absent so callers distinguish absent from explicit `[]`.
 * Preserves exact spelling of `convId` and `label`.
 */
export function parseLocalPins(raw: unknown): LocalPin[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const pins: LocalPin[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.convId === "string" &&
      rec.convId.length > 0 &&
      REF_RE.test(rec.convId) &&
      typeof rec.label === "string" &&
      LABEL_RE.test(rec.label)
    ) {
      pins.push({
        convId: rec.convId,
        label: rec.label,
        ...(isLabelString(rec.role) ? { role: rec.role } : {}),
        ...(isLabelString(rec.profile) ? { profile: rec.profile } : {}),
      });
    }
  }
  return pins;
}

/** Layout for `remote restore`: how recent local sessions map to windows/tabs. */
export type LayoutConfig = {
  /** Dock side of the panel (`"left"` | `"right"`, default `"left"`). */
  panelSide?: PanelSide;
  /** Parked/inactive project paths (`ARCH.md §2`, default `[]`). */
  inactiveProjects?: string[];
  /** Only resume sessions touched within this many hours. */
  maxAgeHours: number;
  /** Max tabs per terminal window. */
  maxPerWindow: number;
  /** Number of shared round-robin windows for ungrouped projects. */
  sharedWindows: number;
  /** Per-project: how many recent sessions to resume (default `multiSessionDefault`). */
  multiSession: Record<string, number>;
  /**
   * Fallback per-project cap when a project has no `multiSession` override.
   * 1 = the old behaviour (one tab per project). <= 0 = no limit (resume EVERY
   * live session of the project) — useful for a full-fleet `remote restore`.
   */
  multiSessionDefault: number;
  /** Explicit windows; their projects leave the shared pool. */
  groups: LayoutGroup[];
};

export type NormalizedLayoutConfig = LayoutConfig & {
  panelSide: PanelSide;
  inactiveProjects: string[];
};

export const DEFAULT_LAYOUT: NormalizedLayoutConfig = {
  panelSide: DEFAULT_PANEL_SIDE,
  inactiveProjects: [],
  maxAgeHours: 48,
  maxPerWindow: 12,
  sharedWindows: 2,
  multiSession: {},
  multiSessionDefault: 1,
  groups: [],
};

/** Explicit token for "never age-filter restore sessions by age". */
export const LAYOUT_MAX_AGE_NO_LIMIT = "none";

function parseLayoutMaxAgeHours(raw: unknown): number {
  if (typeof raw === "string") {
    if (raw.trim().toLowerCase() === LAYOUT_MAX_AGE_NO_LIMIT) {
      return Number.POSITIVE_INFINITY;
    }
  }
  if (
    typeof raw === "number" &&
    Number.isFinite(raw) &&
    raw > 0
  ) {
    return raw;
  }
  return DEFAULT_LAYOUT.maxAgeHours;
}

/**
 * One MCP server provided by an installed plugin package.
 *
 * `command` is always "node" and `args` the script's realpath: some packages
 * (track@0.2.0) have an entrypoint guard that breaks when the script is run
 * through the npm-global bin symlink, so the bare bin name must never be
 * registered — see plugin.ts.
 */
export type PluginMcp = {
  name: string;
  command: string;
  args: string[];
  /**
   * Bin script path relative to the package dir (e.g. "dist/mcp.js") — used by
   * `remote plugin sync` to recompute the realpath inside remote Pods, where
   * the npm global root differs from the local one.
   */
  scriptRel?: string;
};

/**
 * How a plugin is installed in a session Pod. Default (omitted) = `npm`
 * (`npm i -g <pkg>@<version>`). `curl` pipes an installer script
 * (`curl -fsSL <spec> | bash`) — e.g. a Go binary's install.sh. `script` runs
 * an arbitrary shell line (from the user's own config). Lets non-npm tools be
 * propagated the same way.
 */
export type PluginInstall = {
  method: "npm" | "curl" | "script";
  /** curl: the installer URL; script: the shell command. Unused for npm. */
  spec?: string;
};

/** A plugin propagated to sessions (npm pkg, or curl/script installer) + MCP(s). */
export type PluginEntry = {
  pkg: string;
  version: string;
  mcp: PluginMcp[];
  /** Install method; omitted ⇒ npm (pkg@version). */
  install?: PluginInstall;
};

/**
 * h2a launcher contract (opt-in): when a local session starts via `remote run`,
 * also start `h2a mcp-serve` in a side tmux window so the agent is
 * reachable/wakeable by the h2a file-based agent network (~/h2a-workspace/.h2a).
 */
export type H2aConfig = {
  /** Start the h2a window on every `remote run` (default false; `--h2a` forces one run). */
  enabled?: boolean;
  /** Command line run in the dedicated "h2a" window (default: DEFAULT_H2A_COMMAND). */
  command?: string;
  /** Render the reserved bottom status bar in native PTY attach (default true). */
  statusBar?: boolean;
  /** Vibe fleet gate wrapping each Vibe launch; `VIBE_GATE` wins (default none). */
  vibeGate?: string;
  /**
   * Opt-in one-per-user central MCP service for sessions launched by `h2a run`
   * and `h2a restore`. The endpoint is persisted once so host MCP config never
   * needs to contain the rotating central bearer token.
   */
  central?: {
    /** Start/reuse the central service for a local launch (default false). */
    enabled?: boolean;
    /** Preserve even invalid policy through unrelated config rewrites. */
    autoStart?: unknown;
    /** Explicit loopback endpoint. Launch-capable clients persist a UID-derived default. */
    endpoint?: string;
  };
};

/** Default h2a side-window command (a2a-cli launcher contract). */
export const DEFAULT_H2A_COMMAND =
  "h2a mcp-serve --auto-open --auto-upgrade --wake auto";

/**
 * Local LLM gateway runtime policy. The credential/account material itself
 * lives in ~/.sentropic/llm-mesh.json; this config only records whether remote
 * should reactivate that gateway for local sessions and restore.
 */
export type LlmMeshRuntimeConfig = {
  /** Auto-inject/reactivate llm-mesh for local Claude sessions. Default false. */
  enabled?: boolean;
};

export type TmuxProfileConfig = {
  /** Remote-managed tmux profile name applied to local sessions. Default: remote. */
  profile?: string;
};

export type RemoteCliConfig = {
  defaultRemote?: string;
  token?: string;
  tunnel?: TunnelConfig;
  /** Session target label (where the workload runs). Defaults to scaleway-kapsule. */
  defaultTarget?: string;
  /** Tool CLIs whose auth to bundle into deported sessions by default (scw, gh, …). */
  defaultTools?: string[];
  /** `remote restore` layout (windows/tabs from recent local sessions). */
  layout?: Partial<LayoutConfig>;
  /** Plugins installed via `remote plugin add` (synced to Pods via `remote plugin sync`). */
  plugins?: PluginEntry[];
  /** h2a launcher contract for `remote run` (opt-in side window). */
  h2a?: H2aConfig;
  /** Local LLM gateway runtime policy (credentials remain in ~/.sentropic). */
  llmMesh?: LlmMeshRuntimeConfig;
  /** Remote-managed tmux config profile for local tmux sessions. */
  tmux?: TmuxProfileConfig;
  /** Native terminal status bar configuration (default enabled). */
  statusBar?: boolean | { enabled?: boolean };
  /** Native right panel (default disabled; opt-in only). */
  rightPanel?: {
    enabled?: boolean;
    width?: number;
    /** Optional per-project journal-of-record override (`PANEL §4.3`). */
    trackDirs?: Record<string, string>;
  };
  /** P4 — default concurrency cap for delegated jobs (local AND remote). */
  maxConcurrent?: number;
  /**
   * Declarative OAuth/MCP federation list for `h2a cluster` (read-only for agents;
   * preserved across config updates, never mutated by agent tools).
   */
  sentropic?: SentropicUserConfig;
  /** Owner opt-in for transitional AGY cage backend ("agy-cage-v1", disabled by default). */
  agyBuildBackend?: string;
};

/** Default session target when none is configured/passed. */
export const DEFAULT_SESSION_TARGET: SessionTarget = "scaleway-kapsule";

function parseTunnel(raw: unknown): TunnelConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const t = raw as Record<string, unknown>;
  if (
    typeof t.namespace !== "string" ||
    typeof t.service !== "string" ||
    typeof t.localPort !== "number" ||
    typeof t.remotePort !== "number"
  ) {
    return undefined;
  }
  const tunnel: TunnelConfig = {
    namespace: t.namespace,
    service: t.service,
    localPort: t.localPort,
    remotePort: t.remotePort,
  };
  if (typeof t.kubeconfig === "string") tunnel.kubeconfig = t.kubeconfig;
  return tunnel;
}

function parseH2a(raw: unknown): H2aConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const h = raw as Record<string, unknown>;
  const h2a: H2aConfig = {};
  if (typeof h.enabled === "boolean") h2a.enabled = h.enabled;
  if (typeof h.command === "string") h2a.command = h.command;
  if (typeof h.statusBar === "boolean") h2a.statusBar = h.statusBar;
  if (typeof h.vibeGate === "string" && h.vibeGate.trim()) h2a.vibeGate = h.vibeGate.trim();
  if (h.central && typeof h.central === "object") {
    const centralRaw = h.central as Record<string, unknown>;
    const central: NonNullable<H2aConfig["central"]> = {};
    if (typeof centralRaw.enabled === "boolean") central.enabled = centralRaw.enabled;
    if (typeof centralRaw.endpoint === "string" && centralRaw.endpoint.trim()) {
      central.endpoint = centralRaw.endpoint.trim();
    }
    if (Object.hasOwn(centralRaw, "autoStart")) central.autoStart = centralRaw.autoStart;
    if (Object.keys(central).length > 0) h2a.central = central;
  }
  return Object.keys(h2a).length > 0 ? h2a : undefined;
}

function parseLlmMeshRuntime(raw: unknown): LlmMeshRuntimeConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const llmMesh: LlmMeshRuntimeConfig = {};
  if (typeof r.enabled === "boolean") llmMesh.enabled = r.enabled;
  return Object.keys(llmMesh).length > 0 ? llmMesh : undefined;
}

function parseTmuxProfile(raw: unknown): TmuxProfileConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const tmux: TmuxProfileConfig = {};
  if (typeof r.profile === "string" && r.profile.trim()) {
    tmux.profile = r.profile.trim();
  }
  return Object.keys(tmux).length > 0 ? tmux : undefined;
}

function parsePluginMcp(raw: unknown): PluginMcp | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const m = raw as Record<string, unknown>;
  if (
    typeof m.name !== "string" ||
    typeof m.command !== "string" ||
    !Array.isArray(m.args) ||
    !m.args.every((a: unknown) => typeof a === "string")
  ) {
    return undefined;
  }
  const mcp: PluginMcp = {
    name: m.name,
    command: m.command,
    args: m.args as string[],
  };
  if (typeof m.scriptRel === "string") mcp.scriptRel = m.scriptRel;
  return mcp;
}

function parsePlugins(raw: unknown): PluginEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const plugins: PluginEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    if (
      typeof p.pkg !== "string" ||
      typeof p.version !== "string" ||
      !Array.isArray(p.mcp)
    ) {
      continue;
    }
    const mcp = p.mcp
      .map(parsePluginMcp)
      .filter((m): m is PluginMcp => m !== undefined);
    const entry: PluginEntry = { pkg: p.pkg, version: p.version, mcp };
    const install = parsePluginInstall(p.install);
    if (install) entry.install = install;
    plugins.push(entry);
  }
  return plugins;
}

function parsePluginInstall(raw: unknown): PluginInstall | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const i = raw as Record<string, unknown>;
  if (i.method !== "npm" && i.method !== "curl" && i.method !== "script") {
    return undefined;
  }
  const install: PluginInstall = { method: i.method };
  if (typeof i.spec === "string") install.spec = i.spec;
  return install;
}

// Resolved lazily so tests can redirect the config home via
// REMOTE_CLI_CONFIG_HOME without clobbering the real ~/.config.
function sentropicHome(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.REMOTE_CLI_CONFIG_HOME ?? env.HOME ?? homedir(), ".config", "sentropic");
}

// ②b — the config home is migrating remote-cli/ -> h2a/. `h2a/` is canonical
// once migrated; `remote-cli/` stays as a compat SYMLINK so the still-deployed
// legacy `remote` bin reads the SAME state (no split-brain).
const LEGACY_CONFIG_DIR = "remote-cli";
const CANONICAL_CONFIG_DIR = "h2a";

/** Directory h2a reads/writes: canonical `h2a/` if present, else legacy. */
export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = sentropicHome(env);
  const canonical = join(home, CANONICAL_CONFIG_DIR);
  if (existsSync(canonical)) return canonical;
  return join(home, LEGACY_CONFIG_DIR);
}

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveConfigDir(env), "config.json");
}

export interface ConfigHomeMigration {
  readonly migrated: boolean;
  readonly reason: string;
  readonly backup?: string;
}

/**
 * ②b — one-time, idempotent, reversible migration of the config home from the
 * legacy `remote-cli/` to the canonical `h2a/`. Backs up first, moves, then
 * leaves a compat symlink `remote-cli -> h2a` so the legacy `remote` bin keeps
 * reading the exact same state (zero split-brain during coexistence). Any doubt
 * (already migrated, legacy is a symlink/file, backup or move fails) → no-op and
 * the legacy fallback keeps everything working. Reverse: `rm remote-cli && mv
 * h2a remote-cli`. `now` is injected (epoch ms) for a deterministic backup name.
 */
export function migrateConfigHomeIfNeeded(now: number): ConfigHomeMigration {
  const home = sentropicHome();
  const legacy = join(home, LEGACY_CONFIG_DIR);
  const canonical = join(home, CANONICAL_CONFIG_DIR);

  if (existsSync(canonical)) return { migrated: false, reason: "canonical already exists" };
  if (!existsSync(legacy)) return { migrated: false, reason: "no legacy config dir" };

  let st;
  try {
    st = lstatSync(legacy);
  } catch (e) {
    return { migrated: false, reason: `legacy stat failed: ${(e as Error).message}` };
  }
  if (st.isSymbolicLink()) return { migrated: false, reason: "legacy already a symlink" };
  if (!st.isDirectory()) return { migrated: false, reason: "legacy is not a directory" };

  // Backup BEFORE any move — must succeed first.
  const backup = join(home, `${LEGACY_CONFIG_DIR}.bak.${now}`);
  try {
    guardTestStateWrite(home);
    guardTestStateWrite(legacy);
    guardTestStateWrite(canonical);
    guardTestStateWrite(backup);
    cpSync(legacy, backup, { recursive: true });
  } catch (e) {
    return { migrated: false, reason: `backup failed: ${(e as Error).message}` };
  }

  try {
    guardTestStateMove(legacy, canonical);
    renameSync(legacy, canonical);
  } catch (e) {
    return { migrated: false, reason: `rename failed: ${(e as Error).message}`, backup };
  }

  try {
    guardTestStateWrite(legacy);
    guardTestStateWrite(canonical);
    symlinkSync(canonical, legacy, "dir");
  } catch (e) {
    // Data is safe at canonical; without the symlink the legacy `remote` bin
    // would miss it. Roll back the rename so both bins stay on the legacy path.
    try {
      guardTestStateMove(canonical, legacy);
      renameSync(canonical, legacy);
    } catch {
      /* leave data at canonical (still readable by h2a) */
    }
    return { migrated: false, reason: `compat symlink failed: ${(e as Error).message}`, backup };
  }

  return {
    migrated: true,
    reason: `migrated ${legacy} -> ${canonical} (+compat symlink, backup ${backup})`,
    backup,
  };
}

export function normalizeRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Remote URL cannot be empty.");
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported remote URL protocol "${parsed.protocol}". Use http:// or https://.`,
    );
  }
  return trimmed.replace(/\/+$/, "");
}

export function readRemoteConfig(path = resolveConfigPath()): RemoteCliConfig {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      const config: RemoteCliConfig = {};
      if (typeof parsed.defaultRemote === "string")
        config.defaultRemote = parsed.defaultRemote;
      if (typeof parsed.token === "string") config.token = parsed.token;
      if (typeof parsed.defaultTarget === "string")
        config.defaultTarget = parsed.defaultTarget;
      if (typeof parsed.agyBuildBackend === "string") config.agyBuildBackend = parsed.agyBuildBackend;
      if (
        Array.isArray(parsed.defaultTools) &&
        parsed.defaultTools.every((t: unknown) => typeof t === "string")
      ) {
        config.defaultTools = parsed.defaultTools;
      }
      const tunnel = parseTunnel(parsed.tunnel);
      if (tunnel) config.tunnel = tunnel;
      if (parsed.layout && typeof parsed.layout === "object")
        config.layout = parsed.layout as Partial<LayoutConfig>;
      const plugins = parsePlugins(parsed.plugins);
      if (plugins) config.plugins = plugins;
      const h2a = parseH2a(parsed.h2a);
      if (h2a) config.h2a = h2a;
      const llmMesh = parseLlmMeshRuntime(parsed.llmMesh);
      if (llmMesh) config.llmMesh = llmMesh;
      const tmux = parseTmuxProfile(parsed.tmux);
      if (tmux) config.tmux = tmux;
      if (typeof parsed.statusBar === "boolean") {
        config.statusBar = parsed.statusBar;
      } else if (
        parsed.statusBar &&
        typeof parsed.statusBar === "object" &&
        typeof (parsed.statusBar as Record<string, unknown>).enabled === "boolean"
      ) {
        config.statusBar = {
          enabled: (parsed.statusBar as Record<string, unknown>).enabled as boolean,
        };
      }
      if (parsed.rightPanel && typeof parsed.rightPanel === "object") {
        const rp = parsed.rightPanel as Record<string, unknown>;
        let trackDirs: Record<string, string> | undefined;
        if (rp.trackDirs && typeof rp.trackDirs === "object" && !Array.isArray(rp.trackDirs)) {
          const clean: Record<string, string> = {};
          for (const [k, v] of Object.entries(rp.trackDirs as Record<string, unknown>)) {
            if (typeof v === "string" && v.trim().length > 0) clean[k] = v.trim();
          }
          if (Object.keys(clean).length > 0) trackDirs = clean;
        }
        config.rightPanel = {
          ...(typeof rp.enabled === "boolean" ? { enabled: rp.enabled } : {}),
          ...(typeof rp.width === "number" && Number.isFinite(rp.width)
            ? { width: rp.width }
            : {}),
          ...(trackDirs ? { trackDirs } : {}),
        };
      }
      if (
        typeof parsed.maxConcurrent === "number" &&
        Number.isFinite(parsed.maxConcurrent) &&
        parsed.maxConcurrent > 0
      ) {
        config.maxConcurrent = Math.trunc(parsed.maxConcurrent);
      }
      if (parsed.sentropic && typeof parsed.sentropic === "object" && !Array.isArray(parsed.sentropic)) {
        config.sentropic = parsed.sentropic as SentropicUserConfig;
      }
      return config;
    }
    return {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(
      `failed to read remote config: ${(error as Error).message}`,
    );
  }
}

export function isStatusBarEnabled(
  env: NodeJS.ProcessEnv = process.env,
  config?: RemoteCliConfig,
): boolean {
  const rawFlag = env.H2A_STATUS_BAR?.trim().toLowerCase();
  if (rawFlag && ["0", "false", "off", "no", "disabled"].includes(rawFlag)) {
    return false;
  }
  const rawDisable = env.H2A_NO_STATUS_BAR?.trim().toLowerCase();
  if (rawDisable && ["1", "true", "on", "yes"].includes(rawDisable)) {
    return false;
  }
  if (rawFlag && ["1", "true", "on", "yes", "enabled"].includes(rawFlag)) {
    return true;
  }
  try {
    const resolved = config ?? readRemoteConfig();
    if (resolved.statusBar === false) return false;
    if (
      resolved.statusBar &&
      typeof resolved.statusBar === "object" &&
      resolved.statusBar.enabled === false
    ) {
      return false;
    }
    if (resolved.h2a?.statusBar === false) return false;
  } catch {
    // Unreadable config must not crash attach; default to enabled.
  }
  return true;
}

function atomicWriteTextSameDir(path: string, content: string, mode?: number): void {
  const dir = dirname(path);
  guardTestStateWrite(dir);
  guardTestStateWrite(path);
  mkdirSync(dir, { recursive: true });
  let fileMode = mode;
  if (fileMode === undefined) {
    try {
      fileMode = statSync(path).mode & 0o777;
    } catch {
      fileMode = 0o600;
    }
  }
  const tmpPath = join(
    dir,
    `.config.json.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
  );
  guardTestStateWrite(tmpPath);
  guardTestStateMove(tmpPath, path);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx", fileMode);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, path);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* best effort */
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* best effort */
    }
    throw error;
  }
}

export function writeRemoteConfig(config: RemoteCliConfig): void {
  const path = resolveConfigPath();
  atomicWriteTextSameDir(path, JSON.stringify(config, null, 2));
}

export function getDefaultRemote(): string | undefined {
  const config = readRemoteConfig();
  return config.defaultRemote;
}

export function setDefaultRemote(rawUrl: string): string {
  const defaultRemote = normalizeRemoteUrl(rawUrl);
  writeRemoteConfig({ ...readRemoteConfig(), defaultRemote });
  return defaultRemote;
}

export function clearDefaultRemote(): void {
  const { defaultRemote: _drop, ...rest } = readRemoteConfig();
  writeRemoteConfig(rest);
}

export function getDefaultTarget(): SessionTarget {
  const configured = readRemoteConfig().defaultTarget;
  return (configured as SessionTarget | undefined) ?? DEFAULT_SESSION_TARGET;
}

export function setDefaultTarget(value: string): void {
  writeRemoteConfig({ ...readRemoteConfig(), defaultTarget: value });
}

export function getDefaultTools(): string[] {
  return readRemoteConfig().defaultTools ?? [];
}

export function setDefaultTools(tools: string[]): void {
  writeRemoteConfig({ ...readRemoteConfig(), defaultTools: tools });
}

/** Plugins installed via `remote plugin add` (mirrors getDefaultTools). */
export function getPlugins(): PluginEntry[] {
  return readRemoteConfig().plugins ?? [];
}

export function setPlugins(plugins: PluginEntry[]): void {
  writeRemoteConfig({ ...readRemoteConfig(), plugins });
}

/** h2a config merged with defaults (sidecar and central MCP are opt-in). */
export function getH2aConfig(nativeProfile?: string): Required<Omit<H2aConfig, "statusBar" | "vibeGate">> &
  Pick<H2aConfig, "statusBar" | "vibeGate"> & { stockMuseCompanion?: true } {
  const raw = readRemoteConfig().h2a ?? {};
  const stockMuseCompanion = nativeProfile === "muse" && raw.command === undefined;
  return {
    enabled: raw.enabled ?? false,
    command: raw.command ?? (stockMuseCompanion ? DEFAULT_H2A_COMMAND + " --host agent" : DEFAULT_H2A_COMMAND),
    ...(stockMuseCompanion ? { stockMuseCompanion: true } : {}),
    central: raw.central ?? { enabled: false },
    ...(typeof raw.statusBar === "boolean" ? { statusBar: raw.statusBar } : {}),
    ...(raw.vibeGate ? { vibeGate: raw.vibeGate } : {}),
  };
}

export function setH2aConfig(h2a: H2aConfig): void {
  writeRemoteConfig({ ...readRemoteConfig(), h2a });
}

export function getLlmMeshRuntimeConfig(): Required<LlmMeshRuntimeConfig> {
  const raw = readRemoteConfig().llmMesh ?? {};
  return {
    enabled: raw.enabled ?? false,
  };
}

export function setLlmMeshRuntimeConfig(llmMesh: LlmMeshRuntimeConfig): void {
  writeRemoteConfig({ ...readRemoteConfig(), llmMesh });
}

export function getTmuxProfileConfig(): Required<TmuxProfileConfig> {
  const raw = readRemoteConfig().tmux ?? {};
  return { profile: raw.profile ?? "remote" };
}

export function setTmuxProfileConfig(tmux: TmuxProfileConfig): void {
  writeRemoteConfig({ ...readRemoteConfig(), tmux });
}

/**
 * P4 — the configured default concurrency cap for delegated jobs, or undefined
 * when unset (the caller falls back to DEFAULT_MAX_CONCURRENT). The env override
 * `REMOTE_MAX_CONCURRENT` wins so a conductor window can be tuned without writing
 * config.
 */
export function getMaxConcurrent(): number | undefined {
  const env = process.env.REMOTE_MAX_CONCURRENT;
  if (env !== undefined) {
    const n = Number.parseInt(env, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return readRemoteConfig().maxConcurrent;
}

export function setMaxConcurrent(value: number): void {
  writeRemoteConfig({ ...readRemoteConfig(), maxConcurrent: value });
}

/** Generous default age (hours) after which a stuck `running` job is swept → failed. */
export const DEFAULT_JOB_MAX_AGE_HOURS = 24;

/**
 * Max age (hours) a delegated job may stay `running`/`awaiting-decision` before
 * the reconciler sweeps it to `failed` (M2 — convergence: a job whose hook +
 * liveness signal were both lost would otherwise occupy a slot forever).
 * `REMOTE_JOB_MAX_AGE_HOURS` overrides; default is generous (24h) so a genuinely
 * long-running interactive job is never killed prematurely.
 */
export function getJobMaxAgeHours(): number {
  const env = process.env.REMOTE_JOB_MAX_AGE_HOURS;
  if (env !== undefined) {
    const n = Number.parseFloat(env);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_JOB_MAX_AGE_HOURS;
}

export function getTunnel(): TunnelConfig | undefined {
  return readRemoteConfig().tunnel;
}

export function setTunnel(tunnel: TunnelConfig): void {
  writeRemoteConfig({ ...readRemoteConfig(), tunnel });
}

export function clearTunnel(): void {
  const { tunnel: _drop, ...rest } = readRemoteConfig();
  writeRemoteConfig(rest);
}

const V1_ONLY_GROUP_KEYS = [
  "owner",
  "nodeId",
  "revision",
  "members",
  "managers",
  "supervisorAssignmentRef",
] as const;

const H2A_GROUP_V1_ALLOWED_KEYS = new Set<string>([
  "schemaVersion",
  "id",
  "name",
  "owner",
  "nodeId",
  "revision",
  "members",
  "managers",
  "open",
  "permanent",
  "order",
  "supervisorAssignmentRef",
  "title",
  "projects",
  "remote",
  "pinned",
  "managerConvId",
  "parentGroupId",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRefString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && REF_RE.test(value);
}

function isLabelString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && LABEL_RE.test(value);
}

function hasExactKeys(
  rec: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(rec, key)) return false;
  }
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

/**
 * Validate a `schemaVersion: 1` local group against `#/$defs/h2aGroup` and the
 * relational invariants in `ARCH.md §2`. Returns an error reason or `undefined`.
 */
function validateV1H2aGroup(rec: Record<string, unknown>): string | undefined {
  for (const key of Object.keys(rec)) {
    if (!H2A_GROUP_V1_ALLOWED_KEYS.has(key)) {
      return `v1-unevaluated-property:${key}`;
    }
  }
  if (rec.schemaVersion !== 1) return "unsupported-schema-version";
  if (!isValidUlid(rec.id)) return "malformed-id";
  if (rec.parentGroupId !== undefined && !isValidUlid(rec.parentGroupId)) {
    return "malformed-parentGroupId";
  }
  if (!isLabelString(rec.name)) return "invalid-v1-name";
  if (!isLabelString(rec.title)) return "invalid-v1-title";
  if (!isPlainRecord(rec.owner) || !hasExactKeys(rec.owner, ["iss", "sub"]) || !isRefString(rec.owner.iss) || !isRefString(rec.owner.sub)) {
    return "invalid-v1-owner";
  }
  if (!isRefString(rec.nodeId)) return "invalid-v1-nodeId";
  if (!isRefString(rec.revision)) return "invalid-v1-revision";
  if (typeof rec.order !== "number" || !Number.isInteger(rec.order) || rec.order < 0) {
    return "invalid-v1-order";
  }
  if (typeof rec.open !== "boolean") return "invalid-v1-open";
  if (typeof rec.permanent !== "boolean") return "invalid-v1-permanent";
  if (rec.remote !== undefined && rec.remote !== false) return "invalid-v1-remote";
  if (!Array.isArray(rec.projects) || !rec.projects.every(isLabelString)) {
    return "invalid-v1-projects";
  }
  if (!Array.isArray(rec.pinned)) return "invalid-v1-pinned";
  const seenPins = new Set<string>();
  const pinConvIds = new Set<string>();
  for (const p of rec.pinned) {
    if (
      !isPlainRecord(p) ||
      !hasExactKeys(p, ["convId", "label"], ["role", "profile"]) ||
      !isRefString(p.convId) ||
      !isLabelString(p.label) ||
      (p.role !== undefined && !isLabelString(p.role)) ||
      (p.profile !== undefined && !isLabelString(p.profile))
    ) {
      return "invalid-v1-pinned-item";
    }
    const sig = `${p.convId}\x00${p.label}`;
    if (seenPins.has(sig)) return "duplicate-v1-pinned-item";
    seenPins.add(sig);
    pinConvIds.add(p.convId);
  }
  if (!Array.isArray(rec.members)) return "invalid-v1-members";
  const seenMembers = new Set<string>();
  for (const m of rec.members) {
    if (
      !isPlainRecord(m) ||
      !hasExactKeys(m, ["tenantId", "workspaceId", "home", "status"]) ||
      !isRefString(m.tenantId) ||
      !isRefString(m.workspaceId) ||
      typeof m.home !== "boolean" ||
      (m.status !== "active" && m.status !== "inactive")
    ) {
      return "invalid-v1-member";
    }
    const mKey = `${m.tenantId}\x00${m.workspaceId}`;
    if (seenMembers.has(mKey)) return "duplicate-v1-member";
    seenMembers.add(mKey);
  }
  if (!Array.isArray(rec.managers)) return "invalid-v1-managers";
  const seenManagers = new Set<string>();
  let hasPlacementSupervisor = false;
  for (const mgr of rec.managers) {
    if (
      !isPlainRecord(mgr) ||
      !hasExactKeys(
        mgr,
        ["tenantId", "agentRef", "roleRef", "assignmentRef", "targetWorkspaceId", "pinned"],
        ["restoreTarget", "profileRef"],
      ) ||
      !isRefString(mgr.tenantId) ||
      !isRefString(mgr.agentRef) ||
      !isRefString(mgr.roleRef) ||
      (mgr.profileRef !== undefined && !isLabelString(mgr.profileRef)) ||
      !isRefString(mgr.assignmentRef) ||
      !(mgr.targetWorkspaceId === null || isRefString(mgr.targetWorkspaceId)) ||
      typeof mgr.pinned !== "boolean"
    ) {
      return "invalid-v1-manager";
    }
    if (mgr.pinned) {
      if (
        !isPlainRecord(mgr.restoreTarget) ||
        !hasExactKeys(mgr.restoreTarget, ["workspaceId", "scopeRef"]) ||
        !isRefString(mgr.restoreTarget.workspaceId) ||
        !isRefString(mgr.restoreTarget.scopeRef)
      ) {
        return "invalid-v1-manager-restore-target";
      }
    } else if (mgr.restoreTarget !== undefined) {
      return "unexpected-v1-manager-restore-target";
    }
    const mgrSig = JSON.stringify(mgr);
    if (seenManagers.has(mgrSig)) return "duplicate-v1-manager";
    seenManagers.add(mgrSig);
    if (
      rec.permanent === true &&
      mgr.pinned === true &&
      mgr.targetWorkspaceId === null &&
      mgr.assignmentRef === rec.supervisorAssignmentRef
    ) {
      hasPlacementSupervisor = true;
    }
  }
  if (rec.permanent === true) {
    if (rec.open !== true) return "permanent-group-must-be-open";
    if (!isRefString(rec.supervisorAssignmentRef)) return "missing-v1-supervisorAssignmentRef";
    if (!isRefString(rec.managerConvId)) return "missing-v1-managerConvId";
    if (rec.pinned.length < 1 || !pinConvIds.has(rec.managerConvId)) {
      return "v1-managerConvId-not-pinned";
    }
    if (!hasPlacementSupervisor) return "v1-supervisor-manager-missing";
  } else {
    if (rec.supervisorAssignmentRef !== undefined) return "unexpected-v1-supervisorAssignmentRef";
    if (rec.managerConvId !== undefined) return "unexpected-v1-managerConvId";
  }
  return undefined;
}

/**
 * Validate an unversioned local/remote group against `#/$defs/unversionedGroup`
 * (`ARCH.md §2`). Rejects forbidden v1-only keys and malformed IDs so dropping
 * `schemaVersion` can never turn a partial registry record into a local permission.
 */
function validateUnversionedGroup(rec: Record<string, unknown>): string | undefined {
  if (!isLabelString(rec.title)) return "invalid-title";
  for (const forbidden of V1_ONLY_GROUP_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rec, forbidden) && rec[forbidden] !== undefined) {
      return `forbidden-unversioned-field:${forbidden}`;
    }
  }
  if (rec.id !== undefined && !isValidUlid(rec.id)) return "malformed-id";
  if (rec.parentGroupId !== undefined && !isValidUlid(rec.parentGroupId)) {
    return "malformed-parentGroupId";
  }
  if (rec.open !== undefined && typeof rec.open !== "boolean") return "invalid-open";
  if (rec.permanent !== undefined && typeof rec.permanent !== "boolean") return "invalid-permanent";
  if (
    rec.order !== undefined &&
    (typeof rec.order !== "number" || !Number.isInteger(rec.order) || rec.order < 0)
  ) {
    return "invalid-order";
  }
  if (rec.remote !== undefined && typeof rec.remote !== "boolean") return "invalid-remote";
  if (rec.permanent === true && rec.open === false) return "permanent-group-must-be-open";
  if (rec.permanent === true && rec.remote === true) return "permanent-group-cannot-be-remote";
  if (rec.managerConvId !== undefined && !isRefString(rec.managerConvId)) {
    return "invalid-managerConvId";
  }
  return undefined;
}

function normalizeLayoutGroup(raw: unknown): LayoutGroup | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const rec = raw;
  if (isUnsupportedLayoutGroupVersion(rec)) {
    // ARCH.md §2: never fall back from an unsupported schemaVersion to the
    // unversioned decoder; preserve the group verbatim for read-only display.
    return {
      ...(rec as LayoutGroup),
      title: isLabelString(rec.title) ? rec.title : "(unsupported group)",
      readOnlyReason: `unsupported-schema-version:${String(rec.schemaVersion)}`,
    };
  }
  if (rec.schemaVersion === 1) {
    const v1Err = validateV1H2aGroup(rec);
    if (v1Err !== undefined) {
      // Never fall back from an invalid v1 record to the unversioned decoder.
      return {
        ...(rec as LayoutGroup),
        title: isLabelString(rec.title) ? rec.title : "(invalid v1 group)",
        readOnlyReason: v1Err,
      };
    }
  } else {
    const unvErr = validateUnversionedGroup(rec);
    if (unvErr !== undefined) {
      if (!isLabelString(rec.title)) return undefined;
      return {
        ...(rec as LayoutGroup),
        title: rec.title,
        readOnlyReason: unvErr,
      };
    }
  }
  if (!isLabelString(rec.title)) return undefined;
  const pinned = Object.prototype.hasOwnProperty.call(rec, "pinned")
    ? parseLocalPins(rec.pinned)
    : undefined;
  const projects = Array.isArray(rec.projects)
    ? rec.projects.filter((p): p is string => typeof p === "string" && LABEL_RE.test(p))
    : undefined;
  const group: LayoutGroup = {
    ...(rec as LayoutGroup),
    title: rec.title,
    ...(projects !== undefined ? { projects } : {}),
    ...(typeof rec.remote === "boolean" ? { remote: rec.remote } : {}),
    ...(typeof rec.open === "boolean" ? { open: rec.open } : {}),
    ...(typeof rec.permanent === "boolean" ? { permanent: rec.permanent } : {}),
    ...(validPortfolioOrder(rec.order) !== undefined ? { order: validPortfolioOrder(rec.order) } : {}),
    ...(pinned !== undefined ? { pinned } : {}),
    ...(isRefString(rec.managerConvId) ? { managerConvId: rec.managerConvId } : {}),
  };
  if (pinned === undefined) {
    delete group.pinned;
  }
  if (validPortfolioOrder(rec.order) === undefined) {
    delete group.order;
  }
  return group;
}

/**
 * Single layout normalizer for CLI, station, native attach, and dry-run
 * (`ARCH.md §2`). Preserves existing order unless `order` / `permanent` dictate otherwise.
 */
export function normalizeLayoutConfig(
  rawLayout?: Partial<LayoutConfig> | Record<string, unknown>,
): NormalizedLayoutConfig {
  const raw = (rawLayout ?? {}) as Record<string, unknown>;
  const inactiveProjects = Array.isArray(raw.inactiveProjects)
    ? raw.inactiveProjects.filter((p): p is string => typeof p === "string" && LABEL_RE.test(p))
    : DEFAULT_LAYOUT.inactiveProjects;
  const groups = Array.isArray(raw.groups)
    ? sortLayoutGroups(
        raw.groups
          .map(normalizeLayoutGroup)
          .filter((g): g is LayoutGroup => g !== undefined),
      )
    : DEFAULT_LAYOUT.groups;
  return {
    panelSide: parsePanelSide(raw.panelSide),
    inactiveProjects,
    maxAgeHours: parseLayoutMaxAgeHours(raw.maxAgeHours),
    maxPerWindow:
      typeof raw.maxPerWindow === "number" && Number.isFinite(raw.maxPerWindow)
        ? raw.maxPerWindow
        : DEFAULT_LAYOUT.maxPerWindow,
    sharedWindows:
      typeof raw.sharedWindows === "number" && Number.isFinite(raw.sharedWindows)
        ? raw.sharedWindows
        : DEFAULT_LAYOUT.sharedWindows,
    multiSession:
      raw.multiSession && typeof raw.multiSession === "object" && !Array.isArray(raw.multiSession)
        ? (raw.multiSession as Record<string, number>)
        : DEFAULT_LAYOUT.multiSession,
    multiSessionDefault:
      typeof raw.multiSessionDefault === "number" && Number.isFinite(raw.multiSessionDefault)
        ? raw.multiSessionDefault
        : DEFAULT_LAYOUT.multiSessionDefault,
    groups,
  };
}

/** Layout config merged with defaults (used by `remote restore`). */
export function getLayoutConfig(): NormalizedLayoutConfig {
  return normalizeLayoutConfig(readRemoteConfig().layout);
}

// --- RFC 8259 surgical raw-JSON span patcher for `layout.groups[i].open` ---
// Guarantees byte-for-byte preservation of every untouched field, comment-free
// formatting, key order, indentation, compact arrays, and trailing newline.

function skipJsonWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) i += 1;
    else break;
  }
  return i;
}

function scanJsonString(text: string, start: number): { value: string; end: number } | undefined {
  if (text.charCodeAt(start) !== 0x22 /* " */) return undefined;
  let i = start + 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 0x22 /* " */) {
      try {
        return { value: JSON.parse(text.slice(start, i + 1)) as string, end: i + 1 };
      } catch {
        return undefined;
      }
    }
    i += 1;
  }
  return undefined;
}

function scanJsonValueEnd(text: string, start: number): number | undefined {
  const i = skipJsonWs(text, start);
  if (i >= text.length) return undefined;
  const ch = text[i];
  if (ch === '"') {
    return scanJsonString(text, i)?.end;
  }
  if (ch === "{") {
    let cur = skipJsonWs(text, i + 1);
    if (text[cur] === "}") return cur + 1;
    for (;;) {
      const k = scanJsonString(text, cur);
      if (!k) return undefined;
      cur = skipJsonWs(text, k.end);
      if (text[cur] !== ":") return undefined;
      const valEnd = scanJsonValueEnd(text, cur + 1);
      if (valEnd === undefined) return undefined;
      cur = skipJsonWs(text, valEnd);
      if (text[cur] === "}") return cur + 1;
      if (text[cur] !== ",") return undefined;
      cur = skipJsonWs(text, cur + 1);
    }
  }
  if (ch === "[") {
    let cur = skipJsonWs(text, i + 1);
    if (text[cur] === "]") return cur + 1;
    for (;;) {
      const valEnd = scanJsonValueEnd(text, cur);
      if (valEnd === undefined) return undefined;
      cur = skipJsonWs(text, valEnd);
      if (text[cur] === "]") return cur + 1;
      if (text[cur] !== ",") return undefined;
      cur = skipJsonWs(text, cur + 1);
    }
  }
  let end = i;
  while (end < text.length) {
    const c = text[end]!;
    if (c === "," || c === "}" || c === "]" || c === " " || c === "\t" || c === "\n" || c === "\r") {
      break;
    }
    end += 1;
  }
  return end > i ? end : undefined;
}

function findObjectPropertySpan(
  text: string,
  objStart: number,
  targetKey: string,
): { valueStart: number; valueEnd: number } | undefined {
  let cur = skipJsonWs(text, objStart);
  if (text[cur] !== "{") return undefined;
  cur = skipJsonWs(text, cur + 1);
  if (text[cur] === "}") return undefined;
  for (;;) {
    const key = scanJsonString(text, cur);
    if (!key) return undefined;
    cur = skipJsonWs(text, key.end);
    if (text[cur] !== ":") return undefined;
    const valStart = skipJsonWs(text, cur + 1);
    const valEnd = scanJsonValueEnd(text, valStart);
    if (valEnd === undefined) return undefined;
    if (key.value === targetKey) {
      return { valueStart: valStart, valueEnd: valEnd };
    }
    cur = skipJsonWs(text, valEnd);
    if (text[cur] === "}") return undefined;
    if (text[cur] !== ",") return undefined;
    cur = skipJsonWs(text, cur + 1);
  }
}

function findArrayElementSpan(
  text: string,
  arrStart: number,
  targetIndex: number,
): { start: number; end: number } | undefined {
  let cur = skipJsonWs(text, arrStart);
  if (text[cur] !== "[") return undefined;
  cur = skipJsonWs(text, cur + 1);
  if (text[cur] === "]") return undefined;
  let idx = 0;
  for (;;) {
    const elemStart = cur;
    const elemEnd = scanJsonValueEnd(text, elemStart);
    if (elemEnd === undefined) return undefined;
    if (idx === targetIndex) {
      return { start: elemStart, end: elemEnd };
    }
    cur = skipJsonWs(text, elemEnd);
    if (text[cur] === "]") return undefined;
    if (text[cur] !== ",") return undefined;
    cur = skipJsonWs(text, cur + 1);
    idx += 1;
  }
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a as Record<string, unknown>);
    const bKeys = Object.keys(b as Record<string, unknown>);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!jsonDeepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function serializeRawJsonPreservingStyle(rawText: string, mutatedRoot: unknown): string {
  const trailingNewline = rawText.endsWith("\r\n")
    ? "\r\n"
    : rawText.endsWith("\n")
      ? "\n"
      : "";
  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  const indentMatch = /\r?\n([ \t]+)"/.exec(rawText);
  const indent = indentMatch?.[1] ?? 2;
  let serialized = JSON.stringify(mutatedRoot, null, indent);
  if (eol === "\r\n") serialized = serialized.replace(/\n/g, "\r\n");
  return `${serialized}${trailingNewline}`;
}

/**
 * Surgically update ONLY `layout.groups[groupIndex].open` in `rawText`,
 * preserving every single byte of all other fields and formatting. Verifies
 * that `JSON.parse(patched)` is deep-equal to `expectedMutatedRoot`; falls
 * back to style-preserving `JSON.stringify` if anything differs.
 */
function patchGroupOpenInRawJson(
  rawText: string,
  groupIndex: number,
  open: boolean,
  expectedMutatedRoot: unknown,
): string {
  try {
    const layoutSpan = findObjectPropertySpan(rawText, 0, "layout");
    if (layoutSpan) {
      const groupsSpan = findObjectPropertySpan(rawText, layoutSpan.valueStart, "groups");
      if (groupsSpan) {
        const elemSpan = findArrayElementSpan(rawText, groupsSpan.valueStart, groupIndex);
        if (elemSpan) {
          const openSpan = findObjectPropertySpan(rawText, elemSpan.start, "open");
          let patched: string | undefined;
          if (openSpan) {
            patched = `${rawText.slice(0, openSpan.valueStart)}${open ? "true" : "false"}${rawText.slice(openSpan.valueEnd)}`;
          } else {
            // Insert `"open": <bool>` before the closing `}` of this group object,
            // matching the group's existing multiline vs inline style.
            const groupSlice = rawText.slice(elemSpan.start, elemSpan.end);
            const closeIdx = elemSpan.end - 1;
            if (rawText[closeIdx] === "}") {
              let lastContent = closeIdx - 1;
              while (
                lastContent > elemSpan.start &&
                (rawText[lastContent] === " " ||
                  rawText[lastContent] === "\t" ||
                  rawText[lastContent] === "\n" ||
                  rawText[lastContent] === "\r")
              ) {
                lastContent -= 1;
              }
              const isEmptyObj = rawText[lastContent] === "{";
              const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
              const propIndentMatch = /\r?\n([ \t]+)"/.exec(groupSlice);
              if (propIndentMatch && !isEmptyObj) {
                const propIndent = propIndentMatch[1]!;
                patched = `${rawText.slice(0, lastContent + 1)},${eol}${propIndent}"open": ${open ? "true" : "false"}${rawText.slice(lastContent + 1)}`;
              } else if (!isEmptyObj) {
                patched = `${rawText.slice(0, lastContent + 1)}, "open": ${open ? "true" : "false"}${rawText.slice(lastContent + 1)}`;
              } else {
                patched = `${rawText.slice(0, lastContent + 1)}"open": ${open ? "true" : "false"}${rawText.slice(lastContent + 1)}`;
              }
            }
          }
          if (patched !== undefined) {
            const reparsed = JSON.parse(patched) as unknown;
            if (jsonDeepEqual(reparsed, expectedMutatedRoot)) {
              return patched;
            }
          }
        }
      }
    }
  } catch {
    // Fall back to canonical style-preserving serialization.
  }
  return serializeRawJsonPreservingStyle(rawText, expectedMutatedRoot);
}

/**
 * Persist the `open` state (`true` | `false`) of a portfolio group in
 * `config.json` (`layout.groups`) under the common lock (`ARCH.md §1 L1.1`, `§2`):
 * - Re-reads raw JSON inside the lock (preserving every unknown field across
 *   the root config, `layout`, and every group — including `pinned`, `permanent`,
 *   `managerConvId`, `panelSide`, `inactiveProjects`, etc.).
 * - Resolves target by `id` (`id:<ULID>` or bare `<ULID>`) BEFORE `title`
 *   (`title:<Title>` or bare title shortcut).
 * - Rejects synthetic views, ambiguous keys, malformed IDs, unsupported/invalid
 *   schema records, and attempts to close a `permanent: true` portfolio.
 * - Atomically replaces `config.json` in the same directory (tmp + fsync + rename).
 */
export function setLayoutGroupOpen(
  target: string,
  open: boolean,
): SetLayoutGroupOpenResult {
  if (target.startsWith("view:")) {
    return {
      ok: false,
      status: "not-found",
      found: false,
      changed: false,
      reason: "synthetic-view-not-persisted",
    };
  }
  if (target.startsWith("invalid-id:")) {
    return {
      ok: false,
      status: "error",
      found: false,
      changed: false,
      reason: "malformed-id",
    };
  }
  if (target.startsWith("id:") && !isValidUlid(target.slice(3))) {
    return {
      ok: false,
      status: "error",
      found: false,
      changed: false,
      reason: "malformed-id",
    };
  }

  const configPath = resolveConfigPath();
  try {
    guardTestStateWrite(dirname(configPath));
    guardTestStateWrite(configPath);
  } catch (error) {
    return {
      ok: false,
      status: "error",
      found: false,
      changed: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  let lockFd: number | undefined;
  try {
    lockFd = acquireFileLock(configPath);
  } catch (error) {
    return {
      ok: false,
      status: "error",
      found: false,
      changed: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (lockFd === undefined) {
    return {
      ok: false,
      status: "error",
      found: false,
      changed: false,
      reason: "config-lock-timeout",
    };
  }

  try {
    let rawText: string;
    let fileMode: number | undefined;
    try {
      rawText = readFileSync(configPath, "utf8");
      fileMode = statSync(configPath).mode & 0o777;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        return { ok: false, status: "not-found", found: false, changed: false };
      }
      return {
        ok: false,
        status: "error",
        found: false,
        changed: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    let rawRoot: unknown;
    try {
      rawRoot = JSON.parse(rawText);
    } catch (error) {
      return {
        ok: false,
        status: "error",
        found: false,
        changed: false,
        reason: `invalid-config-json: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!isPlainRecord(rawRoot)) {
      return {
        ok: false,
        status: "error",
        found: false,
        changed: false,
        reason: "invalid-config-root",
      };
    }
    const rawLayout = rawRoot.layout;
    if (!isPlainRecord(rawLayout) || !Array.isArray(rawLayout.groups)) {
      return { ok: false, status: "not-found", found: false, changed: false };
    }
    const rawGroups = rawLayout.groups as unknown[];

    // Resolve target group index: `id` BEFORE `title`, rejecting duplicates.
    let matchedIndices: number[] = [];
    if (target.startsWith("id:")) {
      const rawId = target.slice(3);
      for (let i = 0; i < rawGroups.length; i += 1) {
        const g = rawGroups[i];
        if (isPlainRecord(g) && g.id === rawId) matchedIndices.push(i);
      }
    } else if (target.startsWith("title:")) {
      const rawTitle = target.slice(6);
      for (let i = 0; i < rawGroups.length; i += 1) {
        const g = rawGroups[i];
        if (isPlainRecord(g) && g.title === rawTitle) matchedIndices.push(i);
      }
    } else {
      // Bare identifier: match by exact `id` first, then by exact `title`.
      const idIndices: number[] = [];
      for (let i = 0; i < rawGroups.length; i += 1) {
        const g = rawGroups[i];
        if (isPlainRecord(g) && typeof g.id === "string" && g.id === target) {
          idIndices.push(i);
        }
      }
      if (idIndices.length > 0) {
        if (idIndices.length === 1 && !isValidUlid(target)) {
          return {
            ok: false,
            status: "error",
            found: true,
            changed: false,
            reason: "malformed-id",
          };
        }
        matchedIndices = idIndices;
      } else {
        for (let i = 0; i < rawGroups.length; i += 1) {
          const g = rawGroups[i];
          if (isPlainRecord(g) && g.title === target) matchedIndices.push(i);
        }
      }
    }

    if (matchedIndices.length === 0) {
      return { ok: false, status: "not-found", found: false, changed: false };
    }
    if (matchedIndices.length > 1) {
      const matches = matchedIndices.map((idx) => {
        const g = rawGroups[idx] as Record<string, unknown>;
        return typeof g.id === "string"
          ? `${String(g.title ?? "")} (${g.id})`
          : String(g.title ?? `#${idx}`);
      });
      return {
        ok: false,
        status: "ambiguous",
        found: false,
        changed: false,
        reason: `multiple groups match "${target}"`,
        matches,
      };
    }

    const idx = matchedIndices[0]!;
    const currentRaw = rawGroups[idx] as Record<string, unknown>;

    // Also reject if the uniquely-found group shares a duplicate ULID with another group.
    if (typeof currentRaw.id === "string") {
      const dupIds = rawGroups.filter(
        (g) => isPlainRecord(g) && g.id === currentRaw.id,
      );
      if (dupIds.length > 1) {
        return {
          ok: false,
          status: "ambiguous",
          found: false,
          changed: false,
          reason: `duplicate-group-id:${currentRaw.id}`,
        };
      }
    }

    if (isUnsupportedLayoutGroupVersion(currentRaw)) {
      return {
        ok: false,
        status: "error",
        found: true,
        changed: false,
        reason: `unsupported-schema-version:${String(currentRaw.schemaVersion)}`,
      };
    }
    const validationErr =
      currentRaw.schemaVersion === 1
        ? validateV1H2aGroup(currentRaw)
        : validateUnversionedGroup(currentRaw);
    if (validationErr !== undefined) {
      return {
        ok: false,
        status: "error",
        found: true,
        changed: false,
        reason: validationErr,
      };
    }

    const currentGroup = normalizeLayoutGroup(currentRaw)!;
    const groupKey = layoutGroupKey(currentGroup, idx);

    // At most one permanent local group; a permanent portfolio can never be closed.
    if (currentRaw.permanent === true && open === false) {
      return {
        ok: false,
        status: "permanent",
        found: true,
        changed: false,
        groupKey,
        group: currentGroup,
        reason: "permanent-portfolio-cannot-be-closed",
      };
    }

    const wasOpen = currentRaw.open !== false;
    const changed = wasOpen !== open || currentRaw.open !== open;
    if (!changed) {
      return {
        ok: true,
        status: "saved",
        found: true,
        changed: false,
        groupKey,
        group: currentGroup,
      };
    }

    const previousOpen = currentRaw.open;
    const hadOwnOpen = Object.prototype.hasOwnProperty.call(currentRaw, "open");
    currentRaw.open = open;

    // Validate post-mutation record before writing.
    const postErr =
      currentRaw.schemaVersion === 1
        ? validateV1H2aGroup(currentRaw)
        : validateUnversionedGroup(currentRaw);
    if (postErr !== undefined) {
      if (hadOwnOpen) currentRaw.open = previousOpen;
      else delete currentRaw.open;
      return {
        ok: false,
        status: "error",
        found: true,
        changed: false,
        groupKey,
        group: currentGroup,
        reason: postErr,
      };
    }

    const nextText = patchGroupOpenInRawJson(rawText, idx, open, rawRoot);
    try {
      atomicWriteTextSameDir(configPath, nextText, fileMode);
    } catch (error) {
      if (hadOwnOpen) currentRaw.open = previousOpen;
      else delete currentRaw.open;
      return {
        ok: false,
        status: "error",
        found: true,
        changed: false,
        groupKey,
        group: currentGroup,
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    const nextGroup = normalizeLayoutGroup(currentRaw)!;
    return {
      ok: true,
      status: "saved",
      found: true,
      changed: true,
      groupKey,
      group: nextGroup,
    };
  } finally {
    releaseFileLock(lockFd, configPath);
  }
}

export function setLayoutConfig(layout: Partial<LayoutConfig>): void {
  writeRemoteConfig({ ...readRemoteConfig(), layout });
}

export function getToken(): string | undefined {
  return process.env.REMOTE_TOKEN ?? readRemoteConfig().token;
}

export function setToken(value: string): void {
  writeRemoteConfig({ ...readRemoteConfig(), token: value });
}

export function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

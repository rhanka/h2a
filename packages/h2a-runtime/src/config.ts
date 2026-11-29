import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { guardTestStateMove, guardTestStateWrite } from "./test-state-guard.js";
import { homedir } from "node:os";

import type { SessionTarget } from "./protocol-local.js";
import type {
  SentropicFederationDeclaration,
  SentropicUserConfig,
} from "./sentropic/publish-config.js";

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
};

/**
 * A named terminal window in `remote restore`. A LOCAL group lists `projects`
 * (resumed as local native/tmux sessions) and optional `pinned` conversations.
 * A REMOTE group (`remote: true`) has its tabs filled from the SCW
 * control-plane's live sessions (attached via `--exec`).
 */
export type LayoutGroup = {
  title: string;
  id?: string;
  projects?: string[];
  remote?: boolean;
  /** Portfolio state (`true`/absent = open, `false` = closed). */
  open?: boolean;
  permanent?: boolean;
  /** Exact local pinned conversations (`ARCH.md §2`). Absent means no pins. */
  pinned?: LocalPin[];
  managerConvId?: string;
  /** Schema version (`1` for PaneV1; absent for unversioned groups). */
  schemaVersion?: number;
};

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

const REF_RE = /^\S+$/;
const LABEL_RE = /\S/;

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
      pins.push({ convId: rec.convId, label: rec.label });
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
  /**
   * Opt-in one-per-user central MCP service for sessions launched by `h2a run`
   * and `h2a restore`. The endpoint is persisted once so host MCP config never
   * needs to contain the rotating central bearer token.
   */
  central?: {
    /** Start/reuse the central service for a local launch (default false). */
    enabled?: boolean;
    /** Explicit loopback endpoint; otherwise h2a persists a UID-derived one. */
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
   * Declarative OAuth/MCP federation list for `h2a sentropic` (read-only for agents;
   * preserved across config updates, never mutated by agent tools).
   */
  sentropic?: SentropicUserConfig;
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
  if (h.central && typeof h.central === "object") {
    const centralRaw = h.central as Record<string, unknown>;
    const central: NonNullable<H2aConfig["central"]> = {};
    if (typeof centralRaw.enabled === "boolean") central.enabled = centralRaw.enabled;
    if (typeof centralRaw.endpoint === "string" && centralRaw.endpoint.trim()) {
      central.endpoint = centralRaw.endpoint.trim();
    }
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
function configHome(): string {
  return process.env.REMOTE_CLI_CONFIG_HOME ?? homedir();
}

function sentropicHome(): string {
  return join(configHome(), ".config", "sentropic");
}

// ②b — the config home is migrating remote-cli/ -> h2a/. `h2a/` is canonical
// once migrated; `remote-cli/` stays as a compat SYMLINK so the still-deployed
// legacy `remote` bin reads the SAME state (no split-brain).
const LEGACY_CONFIG_DIR = "remote-cli";
const CANONICAL_CONFIG_DIR = "h2a";

/** Directory h2a reads/writes: canonical `h2a/` if present, else legacy. */
export function resolveConfigDir(): string {
  const canonical = join(sentropicHome(), CANONICAL_CONFIG_DIR);
  if (existsSync(canonical)) return canonical;
  return join(sentropicHome(), LEGACY_CONFIG_DIR);
}

export function resolveConfigPath(): string {
  return join(resolveConfigDir(), "config.json");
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

export function readRemoteConfig(): RemoteCliConfig {
  try {
    const raw = readFileSync(resolveConfigPath(), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      const config: RemoteCliConfig = {};
      if (typeof parsed.defaultRemote === "string")
        config.defaultRemote = parsed.defaultRemote;
      if (typeof parsed.token === "string") config.token = parsed.token;
      if (typeof parsed.defaultTarget === "string")
        config.defaultTarget = parsed.defaultTarget;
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

export function writeRemoteConfig(config: RemoteCliConfig): void {
  const path = resolveConfigPath();
  guardTestStateWrite(dirname(path));
  guardTestStateWrite(path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2), "utf8");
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
export function getH2aConfig(): Required<Omit<H2aConfig, "statusBar">> &
  Pick<H2aConfig, "statusBar"> {
  const raw = readRemoteConfig().h2a ?? {};
  return {
    enabled: raw.enabled ?? false,
    command: raw.command ?? DEFAULT_H2A_COMMAND,
    central: raw.central ?? { enabled: false },
    ...(typeof raw.statusBar === "boolean" ? { statusBar: raw.statusBar } : {}),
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

function normalizeLayoutGroup(raw: unknown): LayoutGroup | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  if (isUnsupportedLayoutGroupVersion(rec)) {
    // ARCH.md §2: never fall back from an unsupported schemaVersion to the
    // unversioned decoder; preserve the group verbatim for read-only display.
    return {
      ...(rec as LayoutGroup),
      title: typeof rec.title === "string" && LABEL_RE.test(rec.title) ? rec.title : "(unsupported group)",
    };
  }
  if (typeof rec.title !== "string" || !LABEL_RE.test(rec.title)) return undefined;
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
    ...(pinned !== undefined ? { pinned } : {}),
    ...(typeof rec.managerConvId === "string" && REF_RE.test(rec.managerConvId)
      ? { managerConvId: rec.managerConvId }
      : {}),
  };
  if (pinned === undefined) {
    delete group.pinned;
  }
  return group;
}

/**
 * Single layout normalizer for CLI, station, native attach, and dry-run
 * (`ARCH.md §2`). Preserves all existing defaults and group ordering.
 */
export function normalizeLayoutConfig(
  rawLayout?: Partial<LayoutConfig> | Record<string, unknown>,
): NormalizedLayoutConfig {
  const raw = (rawLayout ?? {}) as Record<string, unknown>;
  const inactiveProjects = Array.isArray(raw.inactiveProjects)
    ? raw.inactiveProjects.filter((p): p is string => typeof p === "string" && LABEL_RE.test(p))
    : DEFAULT_LAYOUT.inactiveProjects;
  const groups = Array.isArray(raw.groups)
    ? raw.groups
        .map(normalizeLayoutGroup)
        .filter((g): g is LayoutGroup => g !== undefined)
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

/**
 * Persist the `open` state (`true` | `false`) of a portfolio group in
 * `config.json` (`layout.groups`), preserving every other group and config field.
 */
export function setLayoutGroupOpen(
  title: string,
  open: boolean,
): { found: boolean; changed: boolean; group?: LayoutGroup } {
  const cfg = readRemoteConfig();
  const rawLayout = cfg.layout ?? {};
  const existingGroups = Array.isArray(rawLayout.groups) ? rawLayout.groups : DEFAULT_LAYOUT.groups;
  const idx = existingGroups.findIndex((g) => g.title === title);
  if (idx < 0) return { found: false, changed: false };
  const currentGroup = existingGroups[idx]!;
  const wasOpen = isLayoutGroupOpen(currentGroup);
  const changed = wasOpen !== open || currentGroup.open !== open;
  const nextGroup: LayoutGroup = { ...currentGroup, open };
  if (!changed) {
    return { found: true, changed: false, group: nextGroup };
  }
  const nextGroups = existingGroups.map((g, i) => (i === idx ? nextGroup : g));
  writeRemoteConfig({
    ...cfg,
    layout: {
      ...rawLayout,
      groups: nextGroups,
    },
  });
  return { found: true, changed: true, group: nextGroup };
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

/**
 * Station "Dossiers" view: every decision dossier, by workspace (git project).
 *
 * The index is built by the sibling `track dossiers` command (Track owns the
 * journals, the fold and the project identity). This module only asks for it,
 * off the render path, and opens what the owner clicks. It never writes a
 * journal: `track dossiers` and `track focus` are read commands.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";

import { browserCommand } from "../sentropic/browser-open.js";
import type {
  RightPanelDossier,
  RightPanelDossierGroup,
  RightPanelDossierStatus,
  RightPanelDossiers,
} from "./right-panel.js";
import {
  defaultSiblingExec,
  resolveJournalOfRecord,
  resolveTrackBinaryTarget,
  type SiblingBinaryTarget,
  type SiblingExecFn,
} from "./right-panel-snapshot.js";

/** A cold scan of a large source tree takes tens of seconds; a warm one a few. */
export const DOSSIERS_SCAN_TIMEOUT_MS = 60_000;
/** The list is re-read at most this often while the view is shown. */
export const DOSSIERS_TTL_MS = 60_000;
const DOSSIERS_SCHEMA = "track.dossiers.v1";
const STATUSES: ReadonlySet<string> = new Set(["awaiting", "deferred", "decided", "unknown"]);

export const EMPTY_DOSSIERS: RightPanelDossiers = Object.freeze({
  state: "loading",
  awaiting: 0,
  total: 0,
  groups: [],
});

function splitList(raw: string | undefined, separator: string): string[] {
  return (raw ?? "")
    .split(separator)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Directories whose git checkouts are scanned. An explicit list
 * (`H2A_DOSSIER_ROOTS`, then the `configured` option) wins; otherwise the
 * parent directory of every project the station knows a session of.
 */
export function dossierRootsFor(args: {
  projectDirs: readonly string[];
  env?: NodeJS.ProcessEnv | undefined;
  configured?: readonly string[] | undefined;
}): string[] {
  const fromEnv = splitList(args.env?.H2A_DOSSIER_ROOTS, delimiter).filter(isAbsolute);
  if (fromEnv.length > 0) return [...new Set(fromEnv)];
  const configured = (args.configured ?? []).filter((dir) => isAbsolute(dir));
  if (configured.length > 0) return [...new Set(configured)];
  const roots = new Set<string>();
  for (const dir of args.projectDirs) {
    if (!isAbsolute(dir)) continue;
    // The main checkout, even from a linked worktree: its siblings are the other projects.
    const { repoRoot } = resolveJournalOfRecord("", dir);
    if (existsSync(join(repoRoot, ".git"))) roots.add(dirname(repoRoot));
  }
  return [...roots].sort();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dossierOf(raw: unknown): RightPanelDossier | undefined {
  if (!isRecord(raw) || typeof raw.key !== "string" || typeof raw.title !== "string") return undefined;
  if (typeof raw.status !== "string" || !STATUSES.has(raw.status) || !isRecord(raw.open)) return undefined;
  const open = raw.open;
  let target: RightPanelDossier["open"];
  if (open.kind === "file" && typeof open.path === "string") {
    target = { kind: "file", path: open.path };
  } else if (open.kind === "url" && typeof open.url === "string") {
    target = { kind: "url", url: open.url };
  } else if (
    open.kind === "track-focus" &&
    typeof open.trackDir === "string" &&
    typeof open.decisionId === "string" &&
    typeof open.workspace === "string"
  ) {
    target = {
      kind: "track-focus",
      trackDir: open.trackDir,
      decisionId: open.decisionId,
      workspace: open.workspace,
    };
  } else {
    return undefined;
  }
  return {
    key: raw.key,
    title: raw.title,
    status: raw.status as RightPanelDossierStatus,
    date: typeof raw.date === "string" ? raw.date : "",
    openQuestions: typeof raw.openQuestions === "number" ? raw.openQuestions : null,
    open: target,
  };
}

/** Map the JSON of `track dossiers --format json` to the panel model. */
export function dossiersFromIndexJson(raw: unknown): RightPanelDossiers {
  if (!isRecord(raw) || raw.schema !== DOSSIERS_SCHEMA || !Array.isArray(raw.workspaces)) {
    return { state: "unavailable", reason: "unexpected output of track dossiers", awaiting: 0, total: 0, groups: [] };
  }
  const groups: RightPanelDossierGroup[] = [];
  for (const workspace of raw.workspaces) {
    if (!isRecord(workspace) || typeof workspace.name !== "string" || !Array.isArray(workspace.dossiers)) continue;
    const dossiers = workspace.dossiers
      .map(dossierOf)
      .filter((dossier): dossier is RightPanelDossier => dossier !== undefined);
    if (dossiers.length === 0) continue;
    groups.push({
      name: workspace.name,
      awaiting: dossiers.filter((dossier) => dossier.status === "awaiting").length,
      total: dossiers.length,
      dossiers,
    });
  }
  return {
    state: "ready",
    awaiting: groups.reduce((sum, group) => sum + group.awaiting, 0),
    total: groups.reduce((sum, group) => sum + group.total, 0),
    groups,
  };
}

export type DossiersLoaderOptions = Readonly<{
  env?: NodeJS.ProcessEnv | undefined;
  exec?: SiblingExecFn | undefined;
  target?: SiblingBinaryTarget | undefined;
  timeoutMs?: number | undefined;
  ttlMs?: number | undefined;
  now?: (() => number) | undefined;
  /** Explicit roots passed by the embedder. */
  configuredRoots?: readonly string[] | undefined;
  /** Path fragments counted and never opened (added to `H2A_DOSSIERS_RESTRICTED`). */
  restricted?: readonly string[] | undefined;
  onUpdate?: ((dossiers: RightPanelDossiers) => void) | undefined;
}>;

/**
 * Asynchronous, coalesced reader of the dossier index. Rendering and input
 * never wait for it: the panel shows the last list (or "reading…") meanwhile.
 */
export class DossiersLoader {
  readonly #env: NodeJS.ProcessEnv | undefined;
  readonly #exec: SiblingExecFn;
  readonly #target: SiblingBinaryTarget;
  readonly #timeoutMs: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #configuredRoots: readonly string[];
  readonly #restricted: readonly string[];
  readonly #onUpdate: ((dossiers: RightPanelDossiers) => void) | undefined;
  #current: RightPanelDossiers = EMPTY_DOSSIERS;
  #loadedAt: number | undefined;
  #inFlight: Promise<RightPanelDossiers> | undefined;
  #disposed = false;

  constructor(opts: DossiersLoaderOptions = {}) {
    this.#env = opts.env;
    this.#exec = opts.exec ?? defaultSiblingExec;
    this.#target = opts.target ?? resolveTrackBinaryTarget(opts.env ?? process.env);
    this.#timeoutMs = opts.timeoutMs ?? DOSSIERS_SCAN_TIMEOUT_MS;
    this.#ttlMs = opts.ttlMs ?? DOSSIERS_TTL_MS;
    this.#now = opts.now ?? Date.now;
    this.#configuredRoots = opts.configuredRoots ?? [];
    this.#restricted = [
      ...splitList((opts.env ?? process.env).H2A_DOSSIERS_RESTRICTED, ","),
      ...(opts.restricted ?? []),
    ];
    this.#onUpdate = opts.onUpdate;
  }

  current(): RightPanelDossiers {
    return this.#current;
  }

  dispose(): void {
    this.#disposed = true;
  }

  /** Re-read the index when it is older than the TTL (or `force`). Never throws. */
  maybeRefresh(projectDirs: readonly string[], force = false): Promise<RightPanelDossiers> | undefined {
    if (this.#disposed) return undefined;
    if (this.#inFlight) return this.#inFlight;
    if (!force && this.#loadedAt !== undefined && this.#now() - this.#loadedAt < this.#ttlMs) return undefined;
    const work = this.#load(projectDirs)
      .catch(
        (error: unknown): RightPanelDossiers => ({
          ...this.#current,
          state: "unavailable",
          reason: error instanceof Error ? error.message : String(error),
        }),
      )
      .then((next) => {
        this.#inFlight = undefined;
        if (this.#disposed) return this.#current;
        this.#loadedAt = this.#now();
        this.#current = next;
        this.#onUpdate?.(next);
        return next;
      });
    this.#inFlight = work;
    return work;
  }

  async #load(projectDirs: readonly string[]): Promise<RightPanelDossiers> {
    const roots = dossierRootsFor({ projectDirs, env: this.#env ?? process.env, configured: this.#configuredRoots });
    if (roots.length === 0) {
      return { ...this.#current, state: "unavailable", reason: "no project directory known" };
    }
    const args = [...this.#target.prefixArgs, "dossiers", "--format", "json"];
    for (const root of roots) args.push("--root", root);
    for (const fragment of this.#restricted) args.push("--restricted", fragment);
    const result = await this.#exec(this.#target.command, args, {
      timeoutMs: this.#timeoutMs,
      cwd: roots[0]!,
      ...(this.#env ? { env: this.#env } : {}),
    });
    if (!result.ok) {
      // The last good list stays on screen; only its state says it is stale.
      const reason = result.reason === "enoent" ? "track not found" : `track dossiers: ${result.reason}`;
      return { ...this.#current, state: "unavailable", reason };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      return { ...this.#current, state: "unavailable", reason: "track dossiers: invalid JSON" };
    }
    return dossiersFromIndexJson(parsed);
  }
}

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => Pick<ChildProcess, "on" | "unref">;

/** The opener and its single argument for a local file or an https URL. */
export function dossierOpenCommand(
  target: string,
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { command: string; args: readonly string[] } | undefined {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    try {
      return browserCommand(platform, target, env);
    } catch {
      return undefined; // not https, or carrying credentials: never handed to an opener
    }
  }
  if (!isAbsolute(target) || !existsSync(target)) return undefined;
  if (platform === "win32") return undefined; // local files are opened on POSIX desktops only
  return { command: platform === "darwin" ? "open" : "xdg-open", args: [target] };
}

/** Launch the system opener, detached and without a shell. False when nothing was started. */
export function launchDossierTarget(
  target: string,
  opts: { platform?: NodeJS.Platform; spawn?: SpawnLike; env?: Readonly<Record<string, string | undefined>> } = {},
): boolean {
  const command = dossierOpenCommand(target, opts.platform, opts.env);
  if (!command) return false;
  try {
    const child = (opts.spawn ?? nodeSpawn)(command.command, [...command.args], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      shell: false,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export type DossierTargetResult =
  | { readonly ok: true; readonly target: string }
  | { readonly ok: false; readonly reason: string };

/**
 * What to hand to the opener for one dossier. A Track decision with no stored
 * view is rendered by `track focus` into `renderDir` (station state, private).
 */
export async function resolveDossierTarget(
  dossier: Pick<RightPanelDossier, "open">,
  opts: {
    renderDir?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    exec?: SiblingExecFn | undefined;
    target?: SiblingBinaryTarget | undefined;
    timeoutMs?: number | undefined;
  } = {},
): Promise<DossierTargetResult> {
  const { open } = dossier;
  if (open.kind === "url") return { ok: true, target: open.url };
  if (open.kind === "file") {
    return existsSync(open.path) ? { ok: true, target: open.path } : { ok: false, reason: `missing file ${open.path}` };
  }
  if (opts.renderDir === undefined) return { ok: false, reason: "no directory to render the dossier into" };
  const target = opts.target ?? resolveTrackBinaryTarget(opts.env ?? process.env);
  const result = await (opts.exec ?? defaultSiblingExec)(
    target.command,
    [
      ...target.prefixArgs,
      "focus",
      open.decisionId,
      "--workspace",
      open.workspace,
      "--format",
      "html",
      "--track-dir",
      open.trackDir,
    ],
    {
      timeoutMs: opts.timeoutMs ?? 20_000,
      cwd: dirname(open.trackDir),
      ...(opts.env ? { env: opts.env } : {}),
    },
  );
  if (!result.ok) return { ok: false, reason: `track focus: ${result.reason}` };
  try {
    mkdirSync(opts.renderDir, { recursive: true, mode: 0o700 });
    const file = join(opts.renderDir, `${open.decisionId.replace(/[^A-Za-z0-9._-]/g, "_")}.html`);
    writeFileSync(file, result.stdout, { mode: 0o600 });
    return { ok: true, target: file };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

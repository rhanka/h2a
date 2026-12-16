import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Command } from "commander";
import { resolveXdgConfigHome } from "../onboarding-core.js";
import {
  CLUSTER_PREFIX,
  authStateLine,
  makeRuntime,
  registerClusterAuthVerbs,
  sentropicCliDeps,
  statusForFederation,
  type SentropicCliDeps,
  CLUSTER_OPTION_DESCRIPTION,
  CLUSTER_OPTION_FLAGS,
  FEDERATION_OPTION_DESCRIPTION,
  FEDERATION_OPTION_FLAGS,
} from "./cli.js";
import { resolveAllPublishConfigs, SENTROPIC_ENVIRONMENTS } from "./publish-config.js";
import { publicErrorMessage, SentropicPublishError } from "./publish-errors.js";

export interface ClusterRecord {
  alias: string;
  clusterId: string | null;
  discoveryUrl: string | null;
  issuer: string;
  resources: Record<string, string>;
  endpoints: Record<string, string>;
  trust: "predefined" | "unpaired" | "paired";
  pairedAt: string | null;
}
export interface ClusterRegistry {
  version: 1;
  defaultAlias: string | null;
  clusters: ClusterRecord[];
}

const aliasKey = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const httpsUrl = (value: unknown): boolean =>
  typeof value === "string" && /^https:\/\/[^/@]+(?:\/|$)/u.test(value) &&
  !/[\s\\?#\u0000-\u001f\u007f]/u.test(value) && URL.parse(value)?.protocol === "https:";
const urlMap = (value: unknown): boolean =>
  object(value) && Object.entries(value).every(([key, url]) => aliasKey(key) && key !== "constructor" && httpsUrl(url));

function validCluster(entry: unknown): entry is ClusterRecord {
  if (!object(entry) || Object.keys(entry).length !== 8 || !aliasKey(entry.alias) ||
      !httpsUrl(entry.issuer) || !urlMap(entry.resources) || !urlMap(entry.endpoints)) return false;
  if (entry.clusterId !== null && (typeof entry.clusterId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u.test(entry.clusterId))) return false;
  if (entry.discoveryUrl !== null && !httpsUrl(entry.discoveryUrl)) return false;
  if (entry.trust === "paired") {
    const time = typeof entry.pairedAt === "string" ? Date.parse(entry.pairedAt) : NaN;
    return entry.clusterId !== null && entry.discoveryUrl !== null &&
      Number.isFinite(time) && new Date(time).toISOString() === entry.pairedAt;
  }
  return (entry.trust === "predefined" || entry.trust === "unpaired") && entry.pairedAt === null;
}

function readRegistry(path: string): ClusterRegistry | undefined {
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (object(data) && Object.keys(data).length === 3 && data.version === 1 &&
        Array.isArray(data.clusters) && data.clusters.every(validCluster)) {
      const aliases = new Set(data.clusters.map(({ alias }) => alias));
      if (aliases.size === data.clusters.length &&
          (data.defaultAlias === null || (aliasKey(data.defaultAlias) && aliases.has(data.defaultAlias)))) {
        return { version: 1, defaultAlias: data.defaultAlias, clusters: data.clusters };
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (!(error instanceof SyntaxError)) throw new SentropicPublishError("config", "Cannot read cluster registry.");
  }
  throw new SentropicPublishError("config", "Invalid cluster registry.");
}

// An absent file imports the legacy catalog once. Versioned files, including empty ones, are authoritative.
function predefinedRegistry(): ClusterRegistry {
  return {
    version: 1, defaultAlias: null,
    clusters: Object.entries(SENTROPIC_ENVIRONMENTS).map(([alias, { issuer, mcpUrl }]) => ({
      alias, clusterId: null, discoveryUrl: null, issuer, resources: { mcp: mcpUrl },
      endpoints: { mcp: mcpUrl }, trust: "predefined", pairedAt: null,
    })),
  };
}

function updateRegistry(path: string, alias?: string): ClusterRegistry {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock`;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch {
    throw new SentropicPublishError("config", "Cluster registry is busy. Try again.");
  }
  try {
    const current = readRegistry(path);
    const next = current ?? predefinedRegistry();
    if (alias !== undefined) findCluster(next, alias);
    if (!current || (alias !== undefined && alias !== next.defaultAlias)) {
      next.defaultAlias = alias ?? next.defaultAlias;
      writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temporary, path);
    }
    return next;
  } finally {
    rmdirSync(lock);
    rmSync(temporary, { force: true });
  }
}
export const loadClusterRegistry = (path: string): ClusterRegistry => readRegistry(path) ?? updateRegistry(path);
function findCluster(registry: ClusterRegistry, alias: string | null): ClusterRecord {
  if (alias === null) throw new SentropicPublishError("usage", "No default cluster. Pass --cluster or run h2a cluster use.");
  const entry = registry.clusters.find((cluster) => cluster.alias === alias);
  if (!entry) throw new SentropicPublishError("usage", "Unknown cluster alias. Run h2a cluster list.");
  return entry;
}

export function resolveClusterDestination(registry: ClusterRegistry, explicitAlias?: string): ClusterRecord {
  const entry = findCluster(registry, explicitAlias ?? registry.defaultAlias);
  if (entry.trust !== "paired") throw new SentropicPublishError("usage", `Cluster "${entry.alias}" needs pairing.`);
  return entry;
}

export function registerClusterCommand(program: Command, {
  path = join(resolveXdgConfigHome(), "sentropic", "h2a", "clusters.json"),
  out = (line: string) => { process.stdout.write(line); },
  err = (line: string) => { process.stderr.write(line); },
  setExitCode = (code: number) => { process.exitCode = code; },
  sentropic = {},
}: {
  path?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
  setExitCode?: (code: number) => void;
  /** Replacements for the process-bound sentropic deps (tests); the login/logout wiring owns them. */
  sentropic?: Partial<SentropicCliDeps>;
} = {}): void {
  const deps: SentropicCliDeps = sentropicCliDeps({
    ...sentropic,
    out: sentropic.out ?? out,
    err: sentropic.err ?? err,
    setExitCode: sentropic.setExitCode ?? setExitCode,
  });
  const cluster = program.command("cluster").description("Manage clusters: list, use, status, login, logout, workspaces, bind, unbind, tools");
  function run(action: () => void): void {
    try {
      action();
    } catch (error) {
      err(`[h2a] cluster: ${publicErrorMessage(error)}\n`);
      setExitCode(1);
    }
  }
  cluster.command("list").description("List registered clusters").action(() => run(() => {
    const { clusters } = loadClusterRegistry(path);
    out(clusters.length ? `${clusters.map(({ alias }) => alias).join("\n")}\n` : "No clusters registered.\n");
  }));
  cluster.command("use <alias>").description("Set the default cluster")
    .action((alias: string) => run(() => updateRegistry(path, alias)));

  /** `--cluster` > default cluster > error, never a silent fallback to a built-in federation. */
  function resolveAlias(explicit?: string): string {
    const registry = loadClusterRegistry(path);
    if (explicit !== undefined) return findCluster(registry, explicit).alias;
    if (registry.defaultAlias === null) {
      throw new SentropicPublishError("usage", "No default cluster. Pass --cluster or run h2a cluster use.");
    }
    return registry.defaultAlias;
  }

  interface ScopeEntry {
    readonly alias: string;
    readonly trust: string;
  }

  cluster
    .command("status")
    .description("Show the default cluster, each cluster's trust and authentication state, and the workspace binding")
    .option(CLUSTER_OPTION_FLAGS, CLUSTER_OPTION_DESCRIPTION)
    .option(FEDERATION_OPTION_FLAGS, FEDERATION_OPTION_DESCRIPTION)
    .option("--json", "machine-readable output")
    .action((opts: { cluster?: string; federation?: string; json?: boolean }) =>
      run(() => {
        const registry = loadClusterRegistry(path);
        const explicit = opts.cluster ?? opts.federation;
        // Registry trust for the registry rows in scope; a bare --federation is a declared federation.
        const scope: ScopeEntry[] =
          opts.cluster !== undefined
            ? [findCluster(registry, opts.cluster)]
            : opts.federation !== undefined
              ? [{ alias: opts.federation, trust: "declared" }]
              : registry.defaultAlias !== null
                ? [findCluster(registry, registry.defaultAlias)]
                : registry.clusters;
        const described = scope.map((entry) => ({
          alias: entry.alias,
          trust: entry.trust,
          authentication: authStateLine(deps, entry.alias),
        }));

        // The historical status detail of every resolved federation (or of the selected one).
        const local = deps.resolveWorkspace(deps.cwd());
        let activeView: ReturnType<typeof statusForFederation> | undefined;
        let allViews: ReturnType<typeof statusForFederation>[] = [];
        let defaultFederation: string | undefined;
        try {
          const resolved = resolveAllPublishConfigs(deps.env, deps.homeDir(), { federation: explicit });
          defaultFederation = resolved.defaultFederation;
          activeView = statusForFederation(makeRuntime(deps, resolved.active), local);
          allViews = resolved.federations.map((cfg) =>
            cfg.federation === resolved.active.federation ? activeView! : statusForFederation(makeRuntime(deps, cfg), local),
          );
        } catch {
          activeView = undefined;
          allViews = [];
        }

        if (opts.json) {
          out(
            `${JSON.stringify(
              {
                ...(activeView?.json ?? {}),
                defaultFederation: defaultFederation ?? null,
                federations: allViews.map((view) => view.json),
                defaultCluster: registry.defaultAlias,
                clusters: described,
              },
              null,
              2,
            )}\n`,
          );
          return;
        }
        // `--cluster`/`--federation` shows one federation's detail; otherwise every resolved one.
        const body =
          allViews.length === 0
            ? ""
            : (explicit !== undefined || allViews.length === 1 ? allViews.slice(0, 1) : allViews)
                .map((view) => view.lines.join("\n"))
                .join("\n\n");
        const header = [
          `Default cluster: ${registry.defaultAlias ?? "none"}`,
          ...described.map((entry) => `${entry.alias}: ${entry.trust}`),
          ...described.map((entry) => `${entry.alias}: ${entry.authentication}`),
        ];
        out(`${header.join("\n")}${body === "" ? "" : `\n\n${body}`}\n`);
      }),
    );

  registerClusterAuthVerbs(cluster, deps, resolveAlias);
}

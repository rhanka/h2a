import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Command } from "commander";
import { resolveXdgConfigHome } from "../onboarding-core.js";
import {
  CLUSTER_LOGIN_SURFACE,
  CLUSTER_LOGOUT_SURFACE,
  CLUSTER_PREFIX,
  authStateLine,
  performLogin,
  performLogout,
  runSentropicSubcommand,
  sentropicCliDeps,
  type LoginCliOptions,
  type SentropicCliDeps,
} from "./cli.js";
import { SENTROPIC_ENVIRONMENTS } from "./publish-config.js";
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
  const deps: SentropicCliDeps = sentropicCliDeps({ ...sentropic, out, err, setExitCode });
  const cluster = program.command("cluster").description("Manage clusters: list, use, status, login, logout");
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
  cluster.command("status").description("Show cluster trust, the default, and each cluster's authentication state")
    .option("--cluster <alias>")
    .action(({ cluster: explicitAlias }: { cluster?: string }) => run(() => {
      const registry = loadClusterRegistry(path);
      const alias = explicitAlias ?? registry.defaultAlias;
      const entries = alias === null ? registry.clusters : [findCluster(registry, alias)];
      const lines = entries.map((entry) => `${entry.alias}: ${entry.trust}`);
      out(
        [
          `Default cluster: ${registry.defaultAlias ?? "none"}`,
          ...lines,
          ...entries.map((entry) => `${entry.alias}: ${authStateLine(deps, entry.alias)}`),
        ].join("\n") + "\n",
      );
    }));

  /** `--cluster` > default cluster > error, never a silent fallback to a built-in federation. */
  function destinationAlias(explicit?: string): string {
    if (explicit !== undefined) return findCluster(loadClusterRegistry(path), explicit).alias;
    const fallback = loadClusterRegistry(path).defaultAlias;
    if (fallback === null) throw new SentropicPublishError("usage", "No default cluster. Pass --cluster or run h2a cluster use.");
    return fallback;
  }

  const authOptions = (command: Command) => command
    .option("--cluster <alias>", "the cluster to target (default: the default cluster)")
    .option("--federation <name>", "deprecated alias of --cluster");

  authOptions(cluster.command("login")
    .description("Sign in to a cluster through the browser (OAuth authorization code + PKCE, 127.0.0.1 loopback redirect)")
    .option("--no-browser", "print the sign-in URL instead of opening a browser")
    .option("--tenant <id>", "the sentropic organization (tid) to sign in to, for an account in several")
    .option("--timeout <seconds>", "how long to wait for the browser sign-in (default 300)")
    .option("--no-refresh", "do not ask for a refresh token even when the server offers one"))
    .action((opts: LoginCliOptions & { cluster?: string; federation?: string }) => {
      let alias: string;
      try {
        alias = destinationAlias(opts.cluster ?? opts.federation);
      } catch (error) {
        err(`${CLUSTER_PREFIX} ${publicErrorMessage(error)}\n`);
        setExitCode(1);
        return;
      }
      return runSentropicSubcommand(deps, { federation: alias }, (rt) => performLogin(rt, deps, opts, CLUSTER_LOGIN_SURFACE));
    });

  authOptions(cluster.command("logout")
    .description("Revoke the token on the authorization server when it offers revocation, then remove it locally")
    .option("--local-only", "only remove the local token; do not call the authorization server"))
    .action((opts: { cluster?: string; federation?: string; localOnly?: boolean }) => {
      let alias: string;
      try {
        alias = destinationAlias(opts.cluster ?? opts.federation);
      } catch (error) {
        err(`${CLUSTER_PREFIX} ${publicErrorMessage(error)}\n`);
        setExitCode(1);
        return;
      }
      return runSentropicSubcommand(deps, { federation: alias }, (rt) => performLogout(rt, opts, CLUSTER_LOGOUT_SURFACE));
    });
}

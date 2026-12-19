import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Command } from "commander";
import { resolveXdgConfigHome } from "../onboarding-core.js";
import { authStateLine, makeRuntime, registerClusterAuthVerbs, sentropicCliDeps, type SentropicCliDeps } from "./cli.js";
import { readSession } from "./publish-client.js";
import { resolvePublishConfig, readSentropicUserConfig, SENTROPIC_ENVIRONMENTS } from "./publish-config.js";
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

export interface WorkstationCommand {
  verb: string;
  interactive(): boolean;
  run(site: {
    configDir: string; server: string; meshId: string; tenantId: string; userId: string;
    clientVersion: string; out: (line: string) => void;
  }): Promise<string>;
}

export function registerClusterCommand(program: Command, {
  workstation,
  path = join(resolveXdgConfigHome(), "sentropic", "h2a", "clusters.json"),
  out = (line: string) => { process.stdout.write(line); },
  err = (line: string) => { process.stderr.write(line); },
  setExitCode = (code: number) => { process.exitCode = code; },
  sentropic = {},
}: {
  workstation?: WorkstationCommand | undefined;
  path?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
  setExitCode?: (code: number) => void;
  sentropic?: Partial<SentropicCliDeps>;
} = {}): void {
  const deps = sentropicCliDeps({ ...sentropic, out: sentropic.out ?? out, err: sentropic.err ?? err, setExitCode: sentropic.setExitCode ?? setExitCode });
  const cluster = program.command("cluster").description("Manage cluster connections, workstations and workspaces");
  async function run(action: () => void | Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      err(`[h2a] cluster: ${publicErrorMessage(error)}\n`);
      setExitCode(1);
    }
  }
  if (workstation) {
    const { verb } = workstation;
    cluster.command(`${verb} [alias]`)
      .description("Enroll this workstation with site-side human approval. h2a enroll separately registers local session hooks.")
      .option("--confirm <word>", `Type ${verb} in an interactive terminal`)
      .action((alias: string | undefined, opts: { confirm?: string }) => run(async () => {
        if (!workstation.interactive() || opts.confirm !== verb)
          throw new SentropicPublishError("usage", `Requires an interactive terminal and typed confirmation (--confirm ${verb}).`);
        const registry = loadClusterRegistry(path);
        const entry = findCluster(registry, alias ?? registry.defaultAlias);
        const config = resolvePublishConfig(deps.env, deps.homeDir(), { federation: entry.alias });
        const rt = makeRuntime(deps, config);
        const session = readSession(rt);
        if (entry.trust === "unpaired" || config.issuer !== entry.issuer || config.mcpUrl !== entry.resources.mcp ||
            config.issuer !== config.declaredIssuer || config.mcpUrl !== config.declaredMcpUrl ||
            !session.subject || session.expired || session.foreignIssuer)
          throw new SentropicPublishError("login_required", `Check pairing and run h2a cluster login --cluster ${entry.alias}.`);
        // Legacy catalog entries only carried MCP. Their sibling site shares the issuer's tier and domain.
        const builtin = entry.trust === "predefined" && config.builtIn;
        const url = entry.endpoints.workstation ?? entry.endpoints.remote ??
          (builtin && /\bauth\./u.test(entry.issuer) ? entry.issuer.replace(/\bauth\./u, "remote.") : undefined);
        const meshId = builtin ? `remote-${entry.alias}` : entry.clusterId;
        if (!url || !meshId) throw new SentropicPublishError("usage", "Cluster has no workstation site.");
        const server = new URL(url).origin;
        const tenantId = builtin ? "sentropic" : session.tenantId ?? "sentropic";
        const result = await workstation.run({ configDir: dirname(path), server, meshId, tenantId,
          userId: session.subject, clientVersion: rt.clientVersion, out });
        if (result !== "enrolled") throw new SentropicPublishError("authorization", `Workstation enrollment ${result}.`);
        out(`Workstation enrolled at ${server}.\n`);
      }));
  }
  cluster.command("list").description("List registered clusters").action(() => run(() => {
    const { clusters } = loadClusterRegistry(path);
    out(clusters.length ? `${clusters.map(({ alias }) => alias).join("\n")}\n` : "No clusters registered.\n");
  }));
  cluster.command("use <alias>").description("Set the default cluster")
    .action((alias: string) => run(() => { updateRegistry(path, alias); }));
  /** The registry half of `cluster status`: default, trust and redacted auth state per cluster. A `--federation` name with no registry entry yet is shown as declared. */
  function registryLines(explicitAlias?: string): string[] {
    const registry = loadClusterRegistry(path);
    const alias = explicitAlias ?? registry.defaultAlias;
    const entries = alias === null ? registry.clusters : [registry.clusters.find((entry) => entry.alias === alias) ?? { alias, trust: "declared" }];
    return [`Default cluster: ${registry.defaultAlias ?? "none"}`, ...entries.map((entry) => `${entry.alias}: ${entry.trust}`), ...entries.map((entry) => `${entry.alias}: ${authStateLine(deps, entry.alias)}`)];
  }

  /** `--cluster`, or the selected default cluster (`null` when none is selected). A federation the publish config declares is a cluster name too. */
  function resolveAlias(explicit?: string): string | null {
    if (explicit === undefined) return loadClusterRegistry(path).defaultAlias;
    if (readSentropicUserConfig(deps.env, deps.homeDir()).federations.some((entry) => entry.name === explicit)) return explicit;
    return findCluster(loadClusterRegistry(path), explicit).alias;
  }
  registerClusterAuthVerbs(cluster, deps, resolveAlias, registryLines);
}

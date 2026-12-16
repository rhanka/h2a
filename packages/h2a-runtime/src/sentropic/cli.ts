/**
 * The CLI surface of the sentropic publish client, registered under `h2a cluster`.
 *
 *   h2a cluster login [--cluster <alias>] [--federation <name>] [--no-browser] [--tenant <id>] [--timeout <s>] [--no-refresh]
 *   h2a cluster status [--cluster <alias>] [--federation <name>] [--json]
 *   h2a cluster workspaces [--cluster <alias>] [--federation <name>] [--json]
 *   h2a cluster bind <workspace-id> [--cluster <alias>] [--federation <name>]
 *   h2a cluster unbind [--cluster <alias>] [--federation <name>]
 *   h2a cluster logout [--cluster <alias>] [--federation <name>] [--local-only]
 *   h2a cluster tools --cluster <alias> | --federation <name> | --preprod
 *
 * `h2a sentropic` was removed (owner order, 16/12): {@link registerRemovedSentropicCommand} keeps
 * the old verb as a one-line tombstone and nothing else.
 *
 * Named after the enrollment plan's `h2a sentropic enroll|bind|status` group
 * (docs/specs/2026-07-11-sentropic-h2a-enrollment-PLAN.md, Lot 1). `login`, not `enroll`: this
 * verb only authenticates — the runtime's top-level `enroll` is the live-session registry, and
 * the plan's enroll also covers transcript upload consent, which is not part of publishing.
 *
 * Every action runs inside one error boundary that prints a single safe line (publicErrorMessage)
 * and sets exit code 1; no stack, cause or lower-level message is ever printed.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Command } from "commander";

import { openInSystemBrowser } from "./browser-open.js";
import {
  assertFederationTokenGuard,
  bindWorkspace,
  listPublishTools,
  listWorkspaces,
  login,
  logout,
  readSession,
  readWorkspaceBinding,
  shortWorkspace,
  unbindWorkspace,
  type PublishRuntime,
  type WorkspaceEntry,
} from "./publish-client.js";
import { PUBLISH_SCOPES } from "./oauth-pkce.js";
import {
  SENTROPIC_ENV_VARS,
  resolveAllPublishConfigs,
  resolvePublishConfig,
  type ResolvePublishConfigOptions,
  type SentropicPublishConfig,
} from "./publish-config.js";
import { SentropicPublishError, publicErrorMessage } from "./publish-errors.js";
import { REFRESH_LOCK_WAIT_MS } from "./refresh-lock.js";
import { resolveLocalWorkspaceId } from "./workspace-binding.js";

/** Shared `--cluster <alias>` option signature for every `h2a cluster` sub-verb. */
export const CLUSTER_OPTION_FLAGS = "--cluster <alias>";
export const CLUSTER_OPTION_DESCRIPTION = "the cluster to target (default: the registry's default cluster)";
/** The deprecated flag name, accepted as a synonym of `--cluster` until the stored-config migration. */
export const FEDERATION_OPTION_FLAGS = "--federation <name>";
export const FEDERATION_OPTION_DESCRIPTION = "deprecated alias of --cluster, kept for the stored configs";

export interface SentropicCliDeps {
  env: Readonly<Record<string, string | undefined>>;
  fetch: typeof fetch;
  now: () => number;
  /** Launch a browser on `url`; false when none could be launched. */
  openBrowser: (url: string) => boolean;
  /** Results (stdout). */
  out: (text: string) => void;
  /** Progress, warnings, errors (stderr). */
  err: (text: string) => void;
  cwd: () => string;
  /** The durable ws: identity of the git workspace at `cwd`, or undefined. */
  resolveWorkspace: (cwd: string) => string | undefined;
  setExitCode: (code: number) => void;
  homeDir: () => string;
  /** The h2a version announced to the MCP server; empty = read from the runtime package. */
  clientVersion: string;
  /** How long a refresh waits for another h2a process's refresh. */
  refreshLockWaitMs: number;
}

const PREFIX = "[h2a] cluster:";

function runtimeVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** The process-bound defaults, with `overrides` replacing them (tests, and `h2a cluster login`). */
export function sentropicCliDeps(overrides: Partial<SentropicCliDeps> = {}): SentropicCliDeps {
  return { ...unboundDeps(), ...overrides };
}

function unboundDeps(): SentropicCliDeps {
  return {
    env: process.env,
    fetch: globalThis.fetch,
    now: () => Date.now(),
    // No shell: rundll32 url.dll,FileProtocolHandler on Windows, the URL as one argument.
    openBrowser: (url) => openInSystemBrowser(url),
    out: (text) => {
      process.stdout.write(text);
    },
    err: (text) => {
      process.stderr.write(text);
    },
    cwd: () => process.cwd(),
    resolveWorkspace: (cwd) => resolveLocalWorkspaceId(cwd),
    setExitCode: (code) => {
      process.exitCode = code;
    },
    homeDir: () => homedir(),
    // Resolved on first use (guarded), not at registration: registration runs on every h2a start.
    clientVersion: "",
    refreshLockWaitMs: REFRESH_LOCK_WAIT_MS,
  };
}

export function makeRuntime(deps: SentropicCliDeps, config: SentropicPublishConfig): PublishRuntime {
  return {
    config,
    fetch: deps.fetch,
    now: deps.now,
    log: (line) => deps.err(`${line}\n`),
    clientVersion: deps.clientVersion || runtimeVersion(),
    refreshLockWaitMs: deps.refreshLockWaitMs,
  };
}

/**
 * Guarded execution boundary for every `h2a cluster` publish verb (including future subtrees such
 * as `h2a cluster artifact appscript push|get|status`). Resolves the target federation from
 * `options` (`--federation`), environment variables, user config default, or built-in `preprod`.
 */
export async function runSentropicSubcommand(
  deps: SentropicCliDeps,
  options: ResolvePublishConfigOptions,
  action: (rt: PublishRuntime) => Promise<void>,
): Promise<void> {
  try {
    const config = resolvePublishConfig(deps.env, deps.homeDir(), options);
    await action(makeRuntime(deps, config));
  } catch (error) {
    deps.err(`${PREFIX} ${publicErrorMessage(error)}\n`);
    deps.setExitCode(1);
  }
}

export function parseTimeout(raw: string | undefined): number {
  const value = raw === undefined ? 300 : /^\d{1,4}$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= 1 && value <= 3600)) {
    throw new SentropicPublishError("usage", "--timeout must be a number of seconds between 1 and 3600");
  }
  return value;
}

/** The `--no-browser` / `--tenant` / `--timeout` / `--no-refresh` trio every login surface offers. */
export interface LoginCliOptions {
  readonly browser: boolean;
  readonly tenant?: string | undefined;
  /** Raw `--timeout`, parsed inside the boundary so a bad value is a printed usage error. */
  readonly timeout?: string | undefined;
  readonly refresh: boolean;
}

/** Where a login is offered: the prefix of its lines and the command a user re-runs. */
export interface LoginSurface {
  readonly prefix: string;
  readonly command: string;
}

export const CLUSTER_LOGIN_SURFACE: LoginSurface = { prefix: PREFIX, command: "h2a cluster login" };
export const CLUSTER_LOGOUT_SURFACE: LoginSurface = { prefix: PREFIX, command: "h2a cluster logout" };
/** The prefix every `h2a cluster` line carries (the registry verbs print it too). */
export const CLUSTER_PREFIX = PREFIX;

/**
 * The action body of a logout: the revocation and the token store of the historical
 * `h2a sentropic logout`, now reached through `h2a cluster logout`.
 */
export async function performLogout(
  rt: PublishRuntime,
  opts: { readonly localOnly?: boolean | undefined },
  surface: LoginSurface = CLUSTER_LOGOUT_SURFACE,
): Promise<void> {
  const result = await logout(rt, { localOnly: opts.localOnly === true });
  if (!result.wasLoggedIn) {
    rt.log(`${surface.prefix} not logged in`);
    return;
  }
  if (result.server === "revoked") rt.log(`${surface.prefix} token revoked on the authorization server`);
  rt.log(`${surface.prefix} logged out (local token removed)`);
}

/** One redacted authentication line for a federation: subject and tenant, never a token. */
export function authStateLine(deps: SentropicCliDeps, federation: string): string {
  try {
    const config = resolvePublishConfig(deps.env, deps.homeDir(), { federation });
    const session = readSession(makeRuntime(deps, config));
    if (!session.loggedIn) return "not signed in";
    const tenant = session.tenantId !== undefined ? ` (tenant ${session.tenantId})` : "";
    return `signed in as ${session.subject ?? "unknown subject"}${tenant}${session.expired ? ", token expired" : ""}`;
  } catch {
    return "authentication unavailable";
  }
}

/**
 * The action body of a login: one OAuth implementation (PKCE S256, `iss`, `state`, the token
 * store, refresh rotation) reached only through `h2a cluster login`: the token store and every
 * flag are the historical sentropic ones.
 */
export async function performLogin(
  rt: PublishRuntime,
  deps: SentropicCliDeps,
  opts: LoginCliOptions,
  surface: LoginSurface = CLUSTER_LOGIN_SURFACE,
): Promise<void> {
  const { prefix, command } = surface;
  const timeoutSeconds = parseTimeout(opts.timeout);
  const browser = opts.browser && deps.env.H2A_NO_BROWSER !== "1" ? deps.openBrowser : undefined;
  const result = await login(rt, {
    openBrowser: browser,
    ...(opts.tenant !== undefined ? { tenant: opts.tenant } : {}),
    timeoutSeconds,
    refresh: opts.refresh,
  });
  const who = result.email !== undefined ? `${result.email} (account ${result.subject})` : `account ${result.subject}`;
  rt.log(`${prefix} signed in as ${who}${result.tenantId !== undefined ? `, tenant ${result.tenantId}` : ""}`);
  rt.log(
    `${prefix} token valid until ${result.expiresAt}; ` +
      (result.refreshable
        ? "a refresh token is stored and rotated on every refresh"
        : `no refresh token: run \`${command}\` again when it expires`),
  );
  if (result.tenantId === undefined) {
    rt.log(
      `${prefix} warning: the token carries no tenant (tid), and the MCP resource server refuses such a token; ` +
        `an account in several organizations must pick one: \`${command} --tenant <id>\``,
    );
  }
  if (result.grantedScope !== undefined) {
    const granted = new Set(result.grantedScope.split(" ").filter(Boolean));
    const missing = (rt.config.scopes ?? PUBLISH_SCOPES).filter((scope) => !granted.has(scope));
    if (missing.length > 0) {
      rt.log(
        `${prefix} warning: ${missing.join(" ")} ${missing.length === 1 ? "was" : "were"} not granted: ` +
          "the resource server will refuse what needs it (the h2a-cli client must be allowed the MCP scopes)",
      );
    }
  }
}

export function statusForFederation(
  rt: PublishRuntime,
  local: string | undefined,
): { lines: string[]; json: Record<string, unknown> } {
  const { config } = rt;
  const session = readSession(rt);
  let binding: ReturnType<typeof readWorkspaceBinding>;
  let bindingProblem: string | undefined;
  try {
    binding = readWorkspaceBinding(rt, local);
  } catch (error) {
    bindingProblem = publicErrorMessage(error);
  }

  const row = (label: string, value: string) => `  ${label.padEnd(22)}${value}`;
  const header = config.label !== undefined ? `sentropic ${config.federation} (${config.label})` : `sentropic ${config.federation}`;
  const lines = [
    header,
    row("authorization server", config.issuer),
    row("resource server", config.mcpUrl),
    row("client id", config.clientId ?? `not configured (set ${SENTROPIC_ENV_VARS.clientId})`),
  ];
  const loginCmd =
    config.federation === "preprod" ? "h2a cluster login" : `h2a cluster login --cluster ${config.federation}`;
  if (!session.loggedIn) {
    lines.push(row("account", `not logged in — run \`${loginCmd}\``));
  } else {
    lines.push(row("account", session.subject ?? "unknown subject"));
    lines.push(row("tenant", session.tenantId ?? `none in the token — run \`${loginCmd} --tenant <id>\``));
    if (session.expired) {
      lines.push(
        row(
          "token",
          session.refreshable
            ? `expired at ${session.expiresAt ?? "unknown"} (a refresh token is stored: the next use refreshes it)`
            : `expired at ${session.expiresAt ?? "unknown"} — run \`${loginCmd}\``,
        ),
      );
    } else {
      lines.push(row("token", `valid until ${session.expiresAt} (refresh token: ${session.refreshable ? "yes" : "no"})`));
    }
    if (session.scope !== undefined) lines.push(row("scopes", session.scope));
    if (session.foreignIssuer) lines.push(row("warning", "the stored token comes from another authorization server — log in again"));
  }
  if (local === undefined) {
    lines.push(row("workspace", "not inside a git workspace"));
  } else if (bindingProblem !== undefined) {
    lines.push(row("workspace", `${shortWorkspace(local)}: ${bindingProblem}`));
  } else if (binding === undefined) {
    lines.push(
      row("workspace", `${shortWorkspace(local)} not bound — run \`h2a cluster workspaces\`, then \`h2a cluster bind <workspace-id>\``),
    );
  } else {
    lines.push(
      row(
        "workspace",
        `${shortWorkspace(local)} bound to ${binding.workspaceId}` +
          `${binding.tenantId ? ` (tenant ${binding.tenantId})` : ""}, ${binding.boundAt}`,
      ),
    );
    // The publish path refuses such a binding (listPublishTools); status only says so.
    if (binding.federation !== undefined && binding.federation !== config.federation) {
      lines.push(
        row(
          "warning",
          `the binding was made under federation ${binding.federation}, not ${config.federation}: bind again`,
        ),
      );
    }
    if (session.loggedIn && binding.tenantId !== session.tenantId) {
      lines.push(
        row(
          "warning",
          `the binding was made in tenant ${binding.tenantId ?? "none"}, the token is for tenant ${session.tenantId ?? "none"}: bind again`,
        ),
      );
    }
    if (session.loggedIn && binding.subject !== session.subject) {
      lines.push(row("warning", "the binding was made by another account than the one logged in: bind again"));
    }
  }

  const json: Record<string, unknown> = {
    federation: config.federation,
    environment: config.environment,
    label: config.label ?? null,
    issuer: config.issuer,
    mcpUrl: config.mcpUrl,
    clientId: config.clientId ?? null,
    loggedIn: session.loggedIn,
    subject: session.subject ?? null,
    tenantId: session.tenantId ?? null,
    scope: session.scope ?? null,
    expiresAt: session.expiresAt ?? null,
    expired: session.expired,
    refreshable: session.refreshable,
    localWorkspace: local ?? null,
    binding: binding === undefined ? null : { ...binding },
    bindingProblem: bindingProblem ?? null,
  };
  return { lines, json };
}

/** The listing as a table: `*` marks the workspace bound here; the server-chosen name comes last. */
function workspaceTable(entries: readonly WorkspaceEntry[], bound: string | undefined): string {
  if (entries.length === 0) return "";
  const refWidth = Math.max("workspace".length, ...entries.map((entry) => entry.workspaceRef.length));
  const lines = [`  ${"workspace".padEnd(refWidth)}  ${"role".padEnd(9)}  ${"publishable".padEnd(11)}  name`];
  for (const entry of entries) {
    lines.push(
      `${entry.workspaceRef === bound ? "*" : " "} ${entry.workspaceRef.padEnd(refWidth)}  ${entry.role.padEnd(9)}  ` +
        `${(entry.publishable ? "yes" : "no").padEnd(11)}  ${entry.name}`,
    );
  }
  return `${lines.join("\n")}\n`;
}


/** The targeting flags every `h2a cluster` publish verb offers; the deprecated name stays accepted. */
function clusterTargetOptions(command: Command): Command {
  return command
    .option(CLUSTER_OPTION_FLAGS, CLUSTER_OPTION_DESCRIPTION)
    .option(FEDERATION_OPTION_FLAGS, FEDERATION_OPTION_DESCRIPTION);
}

interface ClusterTargetOptions {
  readonly cluster?: string | undefined;
  readonly federation?: string | undefined;
}

/** `--cluster` when given, else the deprecated `--federation`, else the config's own default. */
const targetFederation = (opts: ClusterTargetOptions): string | undefined => opts.cluster ?? opts.federation;

/**
 * Register the publish verbs on the `cluster` command the registry owns. `resolveAlias` maps an
 * optional `--cluster` to a registered alias, refusing when there is neither a flag nor a default.
 * One OAuth implementation and one token store, unchanged from `h2a sentropic`.
 */
export function registerClusterAuthVerbs(
  cluster: Command,
  deps: SentropicCliDeps,
  resolveAlias: (explicit?: string) => string,
): void {
  clusterTargetOptions(cluster.command("workspaces"))
    .description("List the sentropic workspaces this account can read: id, role, publishable, name (never the token)")
    .option("--json", "machine-readable output")
    .action((opts: ClusterTargetOptions & { json?: boolean }) =>
      runSentropicSubcommand(deps, { federation: targetFederation(opts) }, async (rt) => {
        const listing = await listWorkspaces(rt, deps.resolveWorkspace(deps.cwd()));
        const bound = listing.boundWorkspaceRef;
        if (opts.json) {
          const workspaces = listing.workspaces.map((entry) => ({ ...entry, boundHere: entry.workspaceRef === bound }));
          const payload = {
            federation: rt.config.federation,
            workspaces,
            boundWorkspaceRef: bound ?? null,
            staleBinding: listing.staleBinding,
            ignored: listing.ignored,
          };
          deps.out(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          deps.out(workspaceTable(listing.workspaces, bound));
        }
        const where = listing.tenantId !== undefined ? ` in tenant ${listing.tenantId}` : "";
        const marked = listing.workspaces.some((entry) => entry.workspaceRef === bound);
        rt.log(
          listing.workspaces.length === 0
            ? `${PREFIX} no workspace is readable by this account${where}`
            : `${PREFIX} ${listing.workspaces.length} workspace${listing.workspaces.length === 1 ? "" : "s"} readable by this account${where}` +
                `${marked ? " (* = bound here)" : ""}; bind one with \`h2a cluster bind <workspace-id>\`. ` +
                "publishable is a hint: the server re-checks at each publish",
        );
        if (listing.ignored > 0) {
          rt.log(`${PREFIX} warning: ${listing.ignored} malformed entr${listing.ignored === 1 ? "y was" : "ies were"} ignored`);
        }
        if (listing.staleBinding && bound !== undefined) {
          rt.log(
            `${PREFIX} warning: the workspace bound here (${bound}) is no longer accessible to this account: ` +
              "bind another one, or `h2a cluster unbind`",
          );
        }
        if (listing.foreignBinding) {
          rt.log(`${PREFIX} warning: this workspace was bound by another account or in another tenant, or under another federation: bind it again`);
        }
      }),
    );

  clusterTargetOptions(cluster.command("bind <workspace-id>"))
    .description("Bind this local workspace to one sentropic workspace you can publish to (checked against workspaces_list)")
    .action((workspaceId: string, opts: ClusterTargetOptions) =>
      runSentropicSubcommand(deps, { federation: targetFederation(opts) }, async (rt) => {
        const { binding, checked, listFailed } = await bindWorkspace(rt, { localWorkspace: deps.resolveWorkspace(deps.cwd()), workspaceId });
        if (checked === undefined) {
          rt.log(
            `${PREFIX} warning: the resource server does not offer workspaces_list yet: workspace ${binding.workspaceId} is bound ` +
              "without validation; the server checks it at publish",
          );
        }
        if (listFailed) {
          rt.log(
            `${PREFIX} warning: tools/list for workspace ${binding.workspaceId} answered JSON-RPC -32603: this account may not ` +
              `read it${binding.tenantId !== undefined ? ` in tenant ${binding.tenantId}` : ""}; every call carries its workspaceRef, ` +
              `and \`h2a cluster tools --cluster ${rt.config.federation}\` probes it`,
          );
        }
        rt.log(
          `${PREFIX} bound ${shortWorkspace(binding.localWorkspace)} to sentropic workspace ${binding.workspaceId}` +
            (checked !== undefined ? ` (${checked.name}, ${checked.role}; publishable now, the server re-checks at each publish)` : ""),
        );
      }),
    );

  clusterTargetOptions(cluster.command("unbind"))
    .description("Remove this local workspace's sentropic binding")
    .action((opts: ClusterTargetOptions) =>
      runSentropicSubcommand(deps, { federation: targetFederation(opts) }, async (rt) => {
        const removed = unbindWorkspace(rt, deps.resolveWorkspace(deps.cwd()));
        rt.log(removed ? `${PREFIX} binding removed` : `${PREFIX} this workspace was not bound`);
      }),
    );

  clusterTargetOptions(
    cluster
      .command("login")
      .description("Sign in to a cluster through the browser (OAuth authorization code + PKCE, 127.0.0.1 loopback redirect)")
      .option("--no-browser", "print the sign-in URL instead of opening a browser")
      .option("--tenant <id>", "the sentropic organization (tid) to sign in to, for an account in several")
      .option("--timeout <seconds>", "how long to wait for the browser sign-in (default 300)")
      .option("--no-refresh", "do not ask for a refresh token even when the server offers one"),
  ).action((opts: LoginCliOptions & ClusterTargetOptions) => {
    let alias: string;
    try {
      alias = opts.cluster !== undefined ? resolveAlias(opts.cluster) : opts.federation ?? resolveAlias();
    } catch (error) {
      deps.err(`${PREFIX} ${publicErrorMessage(error)}\n`);
      deps.setExitCode(1);
      return;
    }
    return runSentropicSubcommand(deps, { federation: alias }, (rt) => performLogin(rt, deps, opts, CLUSTER_LOGIN_SURFACE));
  });

  clusterTargetOptions(
    cluster
      .command("logout")
      .description("Revoke the token on the authorization server when it offers revocation, then remove it locally")
      .option("--local-only", "only remove the local token; do not call the authorization server"),
  ).action((opts: ClusterTargetOptions & { localOnly?: boolean }) => {
    let alias: string;
    try {
      alias = opts.cluster !== undefined ? resolveAlias(opts.cluster) : opts.federation ?? resolveAlias();
    } catch (error) {
      deps.err(`${PREFIX} ${publicErrorMessage(error)}\n`);
      deps.setExitCode(1);
      return;
    }
    return runSentropicSubcommand(deps, { federation: alias }, (rt) => performLogout(rt, opts, CLUSTER_LOGOUT_SURFACE));
  });

  cluster
    .command("tools")
    .description("Probe the publish path: MCP tools/list on a cluster's resource server with the stored token")
    .option(CLUSTER_OPTION_FLAGS, CLUSTER_OPTION_DESCRIPTION)
    .option(FEDERATION_OPTION_FLAGS, "confirm the call to the named declared federation's MCP resource server")
    .option("--preprod", "alias for --federation preprod")
    .action((opts: ClusterTargetOptions & { preprod?: boolean }) =>
      runSentropicSubcommand(deps, { federation: targetFederation(opts), preprod: opts.preprod }, async (rt) => {
        if (opts.federation === undefined && opts.cluster === undefined && opts.preprod !== true) {
          throw new SentropicPublishError(
            "usage",
            "this probe calls the live MCP resource server; pass --federation <name> or --cluster <alias> (or --preprod) to confirm",
          );
        }
        // Anti-exfiltration: the call goes only to a declared federation's resource server (or loopback test server for preprod).
        assertFederationTokenGuard(rt.config);
        const { tools, workspaceId } = await listPublishTools(rt, deps.resolveWorkspace(deps.cwd()));
        deps.out(tools.map((name) => `${name}\n`).join(""));
        rt.log(
          `${PREFIX} ${tools.length} tools on ${rt.config.mcpUrl} for ` +
            (workspaceId !== undefined ? `workspace ${workspaceId}` : "the account's default workspace (this workspace is not bound)"),
        );
      }),
    );
}

/**
 * `h2a sentropic` is gone (owner order, 16/12): every sub-verb, known or not, prints one line on
 * stderr and exits 2. The command stays hidden so `h2a --help` does not list it.
 */
export function registerRemovedSentropicCommand(
  program: Command,
  {
    err = (line: string) => { process.stderr.write(line); },
    setExitCode = (code: number) => { process.exitCode = code; },
  }: { err?: (line: string) => void; setExitCode?: (code: number) => void } = {},
): void {
  program
    .command("sentropic [args...]", { hidden: true })
    .description("removed")
    .allowUnknownOption()
    .allowExcessArguments()
    // `--help` is not a help request for a verb that no longer exists: it prints the same line.
    .helpOption(false)
    .action(() => {
      err("h2a sentropic was removed; use h2a cluster <verb>\n");
      setExitCode(2);
    });
}

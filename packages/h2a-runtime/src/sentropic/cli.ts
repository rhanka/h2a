/**
 * `h2a cluster` — the CLI surface of the sentropic publish client.
 *
 * `h2a sentropic` was removed (owner order, 16/12): only the hidden tombstone is left.
 *
 * Named after the enrollment plan's sentropic group (docs/specs/2026-07-11-sentropic-h2a-enrollment-PLAN.md, Lot 1):
 * `login`, not `enroll`: this verb only authenticates — the runtime's top-level `enroll` is the live-session
 * registry, and the plan's enroll also covers transcript upload consent, which is not part of publishing.
 *
 * Every action runs inside one error boundary that prints a single safe line (publicErrorMessage)
 * and sets exit code 1; no stack, cause or lower-level message is ever printed.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  CLUSTER_ENROLL_MESSAGES,
  CLUSTER_ENROLL_USAGE,
  formatClusterEnrollCommand,
  parseClusterEnrollArgs,
  resolveRemoteControlEnabled,
} from "@sentropic/cluster-mesh/workstation/consent";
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
  qualificationPublishConfig,
  readSentropicUserConfig,
  resolveAllPublishConfigs,
  resolvePublishConfig,
  type ResolvePublishConfigOptions,
  type SentropicPublishConfig,
  SentropicPublishError,
  publicErrorMessage,
  REFRESH_LOCK_WAIT_MS,
} from "@sentropic/cluster-mesh/workstation/publish-client";
import { chooseRemoteCluster, type RemoteProfileCandidate } from "./remote-chooser.js";
import { resolveLocalWorkspaceId } from "./workspace-binding.js";

/** The deprecated `--federation <name>` spelling of `--cluster <alias>`, kept on every publish sub-verb. */
export const FEDERATION_OPTION_FLAGS = "--federation <name>";
export const FEDERATION_OPTION_DESCRIPTION =
  "deprecated spelling of --cluster <alias>: the declared OAuth/MCP federation to target (precedence: flag > cluster default > env > config default; no fallback)";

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
  /** Remote V6 client profile candidates. Source-gap P: no distribution exists yet, so none by default. */
  remoteProfiles?: (() => readonly RemoteProfileCandidate[]) | undefined;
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

export function sentropicCliDeps(overrides: Partial<SentropicCliDeps> = {}): SentropicCliDeps {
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
    ...overrides,
  };
}

function makeRuntime(deps: SentropicCliDeps, config: SentropicPublishConfig): PublishRuntime {
  return {
    config,
    fetch: deps.fetch,
    now: deps.now,
    log: (line) => deps.err(`${line}\n`),
    clientVersion: deps.clientVersion || runtimeVersion(),
    refreshLockWaitMs: deps.refreshLockWaitMs,
  };
}

/** Guarded boundary for every publish sub-verb under `h2a cluster`: resolves the target from `--cluster` / `--federation`, env or config default; nothing selected is refused. */
export async function runSentropicSubcommand(
  deps: SentropicCliDeps,
  options: ResolvePublishConfigOptions,
  action: (rt: PublishRuntime) => Promise<void>,
  resolve = () => resolvePublishConfig(deps.env, deps.homeDir(), options),
): Promise<void> {
  try {
    const config = resolve();
    await action(makeRuntime(deps, config));
  } catch (error) {
    deps.err(`${PREFIX} ${publicErrorMessage(error)}\n`);
    deps.setExitCode(1);
  }
}

function parseTimeout(raw: string | undefined): number {
  const value = raw === undefined ? 300 : /^\d{1,4}$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= 1 && value <= 3600)) {
    throw new SentropicPublishError("usage", "--timeout must be a number of seconds between 1 and 3600");
  }
  return value;
}

function statusForFederation(
  rt: PublishRuntime,
  local: string | undefined,
): { lines: string[]; json: Record<string, unknown> } {
  const { config } = rt;
  // Status is strictly read-only for every federation it lists: no legacy token or binding migration.
  const session = readSession(rt, true);
  let binding: ReturnType<typeof readWorkspaceBinding>;
  let bindingProblem: string | undefined;
  try {
    binding = readWorkspaceBinding(rt, local, true);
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
  const loginCmd = config.federation === "preprod" ? "h2a cluster login" : `h2a cluster login --cluster ${config.federation}`;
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

/** One redacted authentication line for a federation: subject and tenant, never a token. */
export function authStateLine(deps: SentropicCliDeps, federation: string): string {
  try {
    const session = readSession(makeRuntime(deps, resolvePublishConfig(deps.env, deps.homeDir(), { federation })), true);
    const tenant = session.tenantId !== undefined ? ` (tenant ${session.tenantId})` : "";
    return !session.loggedIn ? "not signed in" : `signed in as ${session.subject ?? "unknown subject"}${tenant}${session.expired ? ", token expired" : ""}`;
  } catch {
    return "authentication unavailable";
  }
}

/** Register the publish verbs on the registry's `cluster` command: one OAuth implementation, one token store. */
export function registerClusterAuthVerbs(
  cluster: Command,
  deps: SentropicCliDeps,
  resolveAlias: (explicit?: string) => string | null,
  registryLines: (explicit?: string) => string[] = () => [],
): void {
  cluster.command("login")
    .description("Sign in through the browser (OAuth authorization code + PKCE, 127.0.0.1 loopback redirect)")
    .option("--cluster <alias>", "the cluster to target (default: the default cluster)")
    .option(FEDERATION_OPTION_FLAGS, FEDERATION_OPTION_DESCRIPTION)
    .option("--no-browser", "print the sign-in URL instead of opening a browser")
    .option("--tenant <id>", "the sentropic organization (tid) to sign in to, for an account in several")
    .option("--timeout <seconds>", "how long to wait for the browser sign-in (default 300)")
    .option("--no-refresh", "do not ask for a refresh token even when the server offers one")
    .option("--preprod <clusterId>", "explicit qualification choice: the qualification cluster whose verified profile to sign in to")
    .action((opts: { cluster?: string; federation?: string; preprod?: string; browser: boolean; tenant?: string; timeout?: string; refresh: boolean }) => {
      const { preprod, ...target } = opts;
      if (preprod === undefined) return runClusterVerb(deps, resolveAlias, target, signIn);
      // Remote V6 P: the only path to a preprod target is the qualification profile the chooser verifies for this explicit choice.
      return runSentropicSubcommand(deps, {}, signIn, () => {
        if (target.cluster !== undefined || target.federation !== undefined) throw new SentropicPublishError("usage", "--preprod cannot be combined with --cluster or --federation");
        const chosen = chooseRemoteCluster(deps.remoteProfiles?.() ?? [], { now: deps.now(), choice: { clusterId: preprod, qualification: true } });
        return qualificationPublishConfig(chosen.kind === "chosen" ? chosen.profile : undefined, deps.env, deps.homeDir());
      });
      async function signIn(rt: PublishRuntime): Promise<void> {
        const timeoutSeconds = parseTimeout(opts.timeout);
        const browser = opts.browser && deps.env.H2A_NO_BROWSER !== "1" ? deps.openBrowser : undefined;
        const result = await login(rt, {
          openBrowser: browser,
          ...(opts.tenant !== undefined ? { tenant: opts.tenant } : {}),
          timeoutSeconds,
          refresh: opts.refresh,
        });
        const who = result.email !== undefined ? `${result.email} (account ${result.subject})` : `account ${result.subject}`;
        rt.log(`${PREFIX} signed in as ${who}${result.tenantId !== undefined ? `, tenant ${result.tenantId}` : ""}`);
        rt.log(
          `${PREFIX} token valid until ${result.expiresAt}; ` +
            (result.refreshable
              ? "a refresh token is stored and rotated on every refresh"
              : "no refresh token: run `h2a cluster login` again when it expires"),
        );
        if (result.tenantId === undefined) {
          rt.log(
            `${PREFIX} warning: the token carries no tenant (tid), and the MCP resource server refuses such a token; ` +
              "an account in several organizations must pick one: `h2a cluster login --tenant <id>`",
          );
        }
        if (result.grantedScope !== undefined) {
          const granted = new Set(result.grantedScope.split(" ").filter(Boolean));
          const missing = (rt.config.scopes ?? PUBLISH_SCOPES).filter((scope) => !granted.has(scope));
          if (missing.length > 0) {
            rt.log(
              `${PREFIX} warning: ${missing.join(" ")} ${missing.length === 1 ? "was" : "were"} not granted: ` +
                "the resource server will refuse what needs it (the h2a-cli client must be allowed the MCP scopes)",
            );
          }
        }
      }
    });

  cluster.command("status")
    .description("Show the cluster trust, then the account, tenant, token expiry and this workspace's binding (never the token)")
    .option("--cluster <alias>", "the cluster to target (default: the default cluster)")
    .option(FEDERATION_OPTION_FLAGS, FEDERATION_OPTION_DESCRIPTION)
    .option("--json", "machine-readable output")
    .action(async (opts: { cluster?: string; federation?: string; json?: boolean }) => {
      try {
        const target = (opts.cluster !== undefined ? resolveAlias(opts.cluster) : opts.federation ?? resolveAlias()) ?? undefined;
        const clusters = registryLines(target);
        const catalog = readSentropicUserConfig(deps.env, deps.homeDir());
        // No fallback: with nothing selected, the text status shows the registry only.
        const declared = target === undefined ? opts.json === true || [catalog.defaultFederation, deps.env[SENTROPIC_ENV_VARS.federation], deps.env[SENTROPIC_ENV_VARS.environment]].some(Boolean) : catalog.federations.some((entry) => entry.name === target);
        if (!declared && opts.json) throw new SentropicPublishError("usage", `cluster "${target}" is not declared in the publish config; see h2a cluster list`);
        if (!declared) return deps.out(`${clusters.join("\n")}\n`);
        const resolved = resolveAllPublishConfigs(deps.env, deps.homeDir(), target === undefined ? {} : { federation: target });
        const local = deps.resolveWorkspace(deps.cwd());
        const activeView = statusForFederation(makeRuntime(deps, resolved.active), local);
        const allViews = resolved.federations.map((cfg) =>
          cfg.federation === resolved.active.federation ? activeView : statusForFederation(makeRuntime(deps, cfg), local),
        );
        if (opts.json) {
          const payload: Record<string, unknown> = {
            ...activeView.json,
            defaultFederation: resolved.defaultFederation,
            federations: allViews.map((v) => v.json),
          };
          deps.out(`${JSON.stringify(payload, null, 2)}\n`);
        } else if (target !== undefined || allViews.length === 1) {
          deps.out(`${[...clusters, ...activeView.lines].join("\n")}\n`);
        } else {
          deps.out(`${[clusters.join("\n"), ...allViews.map((v) => v.lines.join("\n"))].join("\n\n")}\n`);
        }
      } catch (error) {
        deps.err(`${PREFIX} ${publicErrorMessage(error)}\n`);
        deps.setExitCode(1);
      }
    });

  cluster.command("workspaces")
    .description("List the sentropic workspaces this account can read: id, role, publishable, name (never the token)")
    .option("--cluster <alias>", "the cluster to target (default: the default cluster)")
    .option(FEDERATION_OPTION_FLAGS, FEDERATION_OPTION_DESCRIPTION)
    .option("--json", "machine-readable output")
    .action((opts: { cluster?: string; federation?: string; json?: boolean }) => runClusterVerb(deps, resolveAlias, opts, async (rt) => {
        const listing = await listWorkspaces(rt, deps.resolveWorkspace(deps.cwd()));
        const bound = listing.boundWorkspaceRef;
        if (opts.json) {
          const workspaces = listing.workspaces.map((entry) => ({ ...entry, boundHere: entry.workspaceRef === bound }));
          deps.out(
            `${JSON.stringify({ federation: rt.config.federation, workspaces, boundWorkspaceRef: bound ?? null, staleBinding: listing.staleBinding, ignored: listing.ignored }, null, 2)}\n`,
          );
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
        if (listing.ignored > 0) rt.log(`${PREFIX} warning: ${listing.ignored} malformed entr${listing.ignored === 1 ? "y was" : "ies were"} ignored`);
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

  cluster.command("bind <workspace-id>")
    .description("Bind this local workspace to one sentropic workspace you can publish to (checked against workspaces_list)")
    .option("--cluster <alias>", "the cluster to target (default: the default cluster)")
    .option(FEDERATION_OPTION_FLAGS, FEDERATION_OPTION_DESCRIPTION)
    .action((workspaceId: string, opts: { cluster?: string; federation?: string }) => runClusterVerb(deps, resolveAlias, opts, async (rt) => {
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

  cluster.command("unbind")
    .description("Remove this local workspace's sentropic binding")
    .option("--cluster <alias>", "the cluster to target (default: the default cluster)")
    .option(FEDERATION_OPTION_FLAGS, FEDERATION_OPTION_DESCRIPTION)
    .action((opts: { cluster?: string; federation?: string }) => runClusterVerb(deps, resolveAlias, opts, async (rt) => {
        const removed = unbindWorkspace(rt, deps.resolveWorkspace(deps.cwd()));
        rt.log(removed ? `${PREFIX} binding removed` : `${PREFIX} this workspace was not bound`);
      }),
    );

  cluster.command("logout")
    .description("Revoke the token on the authorization server when it offers revocation, then remove it locally")
    .option("--cluster <alias>", "the cluster to target (default: the default cluster)")
    .option(FEDERATION_OPTION_FLAGS, FEDERATION_OPTION_DESCRIPTION)
    .option("--local-only", "only remove the local token; do not call the authorization server")
    .action((opts: { cluster?: string; federation?: string; localOnly?: boolean }) => runClusterVerb(deps, resolveAlias, opts, async (rt) => {
        const result = await logout(rt, { localOnly: opts.localOnly === true });
        if (!result.wasLoggedIn) {
          rt.log(`${PREFIX} not logged in`);
          return;
        }
        if (result.server === "revoked") rt.log(`${PREFIX} token revoked on the authorization server`);
        rt.log(`${PREFIX} logged out (local token removed)`);
      }),
    );

  cluster.command("enroll [args...]")
    .description("Enroll this workstation node via the single cluster enroll verb (routes args through cluster-mesh consent/enroll-cli)")
    .allowUnknownOption()
    .helpOption(false)
    .action((args: string[] = []) => {
      const parsed = parseClusterEnrollArgs(args);
      if (!parsed.ok) {
        deps.err(`${PREFIX} ${parsed.message}\n`);
        deps.setExitCode(1);
        return;
      }
      if (parsed.options.help) {
        deps.out(`${CLUSTER_ENROLL_USAGE}\n`);
        return;
      }
      if (!resolveRemoteControlEnabled(deps.env)) {
        deps.err(`${PREFIX} remote control is disabled; enable H2A_REMOTE_CONTROL before enrolling.\n`);
        deps.setExitCode(1);
        return;
      }
      deps.out(`${CLUSTER_ENROLL_MESSAGES.approvalPrompt}\n`);
      deps.out(`${CLUSTER_ENROLL_MESSAGES.noQrNotice}\n`);
      deps.out(`${CLUSTER_ENROLL_MESSAGES.viewAndControlWarning}\n`);
      if (parsed.options.profileUrl && parsed.options.expectedSha256Hex) {
        deps.out(
          `${formatClusterEnrollCommand({
            ...(parsed.options.preprodClusterId !== undefined
              ? { preprodClusterId: parsed.options.preprodClusterId }
              : {}),
            profileUrl: parsed.options.profileUrl,
            sha256Hex: parsed.options.expectedSha256Hex,
          })}\n`,
        );
      }
      deps.err(
        `${PREFIX} h2a does not run the enrollment: run \`cluster-mesh cluster enroll\` yourself (add \`--site <https-origin>\` for a site other than production). If \`cluster-mesh\` is not found, install it globally yourself: \`npm i -g @sentropic/cluster-mesh@0.62.0\`.\n`,
      );
      deps.setExitCode(1);
    });

  cluster.command("tools")
    .description("Probe the publish path: MCP tools/list on a declared federation's resource server with the stored token")
    .option("--cluster <alias>", "the cluster to target (default: the default cluster)")
    .option(FEDERATION_OPTION_FLAGS, "confirm the call to the named declared federation's MCP resource server")
    .action((opts: { cluster?: string; federation?: string }) => runClusterVerb(deps, resolveAlias, opts, async (rt) => {
        if (opts.cluster === undefined && opts.federation === undefined) throw new SentropicPublishError("usage", "this probe calls the live MCP resource server; pass --cluster <alias> (or --federation <name>) to confirm");
        // Anti-exfiltration: the call goes only to a declared federation's resource server.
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

/** `--cluster` > `--federation` > the default cluster > env > config default. Nothing selected is refused (no fallback). */
function runClusterVerb(
  deps: SentropicCliDeps,
  resolveAlias: (explicit?: string) => string | null,
  opts: { cluster?: string; federation?: string },
  action: (rt: PublishRuntime) => Promise<void>,
): Promise<void> | undefined {
  try {
    const target = (opts.cluster !== undefined ? resolveAlias(opts.cluster) : opts.federation ?? resolveAlias()) ?? undefined;
    return runSentropicSubcommand(deps, target !== undefined ? { federation: target } : {}, action);
  } catch (error) {
    deps.err(`${PREFIX} ${publicErrorMessage(error)}\n`);
    deps.setExitCode(1);
    return undefined;
  }
}

/** `h2a sentropic` is gone (owner order, 16/12): every sub-verb, known or not, prints one line on stderr and exits 2. */
export function registerRemovedSentropicCommand(
  program: Command,
  deps: Pick<SentropicCliDeps, "err" | "setExitCode"> = sentropicCliDeps(),
): void {
  program
    .command("sentropic [args...]", { hidden: true })
    // A removed verb has no help of its own: `--help` prints the same one line.
    .allowUnknownOption().helpOption(false)
    .action(() => {
      deps.err("h2a sentropic was removed; use h2a cluster <verb>\n");
      deps.setExitCode(2);
    });
}

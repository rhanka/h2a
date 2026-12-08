import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Vibe seat lane on the local llm-mesh gateway (mistral-vibe provider).
 *
 * The owner refuses API keys, so a `gateway=required` Vibe lane never goes
 * direct to api.mistral.ai: h2a mints an opaque per-session client token the
 * same way the Claude path does (POST /v1/session on the loopback gateway,
 * see `acquireLlmMeshSessionEnv` in gateway-host/daemon.ts and
 * `injectLlmMeshGatewayEnv` in index.ts) and hands Vibe a LANE-LOCAL
 * configuration. The lane home lives under the lane's run-state (0700, files
 * 0600), its only provider points at the local gateway `/v1` base URL, and
 * the token travels exclusively through the named env var below — never the
 * owner's `~/.vibe`, never argv, never logs.
 */

/** Env var named by the lane-local provider config; holds the minted token. */
export const VIBE_GATEWAY_TOKEN_ENV = "H2A_VIBE_GATEWAY_TOKEN";

/**
 * Env var naming the 0600 file the interactive lane spools its token into
 * before starting tmux. The headless lane hands the token to the supervisor
 * through its environment, but the tmux client would carry an exported token
 * in its own argv (`-e NAME=value`); the wrapper reads the file back inside
 * the pane instead. Value is the token WITHOUT its trailing newline.
 */
export const VIBE_GATEWAY_TOKEN_FILE_ENV = "H2A_VIBE_GATEWAY_TOKEN_FILE";

/** Provider entry name inside the lane-local config.toml. */
export const VIBE_GATEWAY_PROVIDER = "h2a-llm-gateway";

/**
 * Exact gateway catalogue ids the mistral-vibe provider serves, DERIVED from
 * the installed llm-mesh catalogue through the sanctioned cluster-mesh
 * re-export (which reads the package's own profile table). A model the
 * installed package does not carry is not served by the enrolled seat, so the
 * lane refuses it instead of hand-maintaining a second list that drifts.
 *
 * It is resolved LAZILY, and the lookup itself lives in
 * `vibe-gateway-catalogue.ts`: this module is imported by `vibe-headless.ts`,
 * which the DIRECT path loads too, so it must not even carry a static import
 * edge to llm-mesh — only `vibeGatewayCatalogue()` pulls that module in.
 */
let catalog: readonly string[] | undefined;

/** The installed catalogue, read on first use (never at import time). */
export async function vibeGatewayCatalogue(): Promise<readonly string[]> {
  if (catalog === undefined) {
    const { installedMistralCatalogue } = await import("./vibe-gateway-catalogue.js");
    catalog = installedMistralCatalogue();
  }
  return catalog;
}

/** An exact catalogue id (validated by `resolveVibeGatewayModel`). */
export type VibeGatewayModelId = string;

/** Lane default when the caller names none; falls back to the first entry. */
const VIBE_GATEWAY_DEFAULT_MODEL = "mistral-large-4";

/**
 * Readable aliases accepted on the gateway lane. Values are the stable aliases
 * llm-mesh itself dereferences (`routing-targets.js:21-22`), resolved against
 * the installed catalogue; identity otherwise.
 */
const VIBE_GATEWAY_ALIASES: Readonly<Record<string, string>> = {
  "glm-5.3": "zai-glm-5-3",
  "glm-5-3": "zai-glm-5-3",
  "glm5.3": "zai-glm-5-3",
  "zai-glm-5.3": "zai-glm-5-3",
  "glm-5.3-flash": "zai-glm-5-3-flash",
  "glm-5-3-flash": "zai-glm-5-3-flash",
  "deepseek-4.1-flash": "deepseek-v4-1-flash-1017",
  "deepseek-4-1-flash": "deepseek-v4-1-flash-1017",
  "mistral-large": "mistral-large-4",
  "mistral-medium": "mistral-medium-3.5",
  "mistral-medium-3-5": "mistral-medium-3.5",
  "mistral-small": "mistral-small-2603",
};

export class VibeGatewayModelError extends Error {
  readonly code = "vibe-gateway-model-unsupported";
  constructor(model: string, available: readonly string[] = []) {
    super(
      `vibe gateway lane refuses model '${model}': not in the installed llm-mesh catalogue ` +
        `for the mistral-vibe provider (${available.join(", ")})`,
    );
    this.name = "VibeGatewayModelError";
  }
}

export class VibeGatewayUnavailableError extends Error {
  readonly code = "vibe-gateway-unavailable";
  constructor() {
    super(
      "vibe gateway lane requires the local llm-mesh gateway, which is not running or ready; " +
        "no agent was started (run `h2a llm-mesh start` and enroll the mistral-vibe provider first)",
    );
    this.name = "VibeGatewayUnavailableError";
  }
}

/**
 * Resolve a requested model to its exact gateway catalogue id. `undefined`
 * stays undefined (the lane default applies). Aliases dereference first, then
 * the installed catalogue is the only authority: a model it lacks is refused
 * with a typed error — never mapped, never sent upstream.
 */
export async function resolveVibeGatewayModel(
  model: string | undefined,
): Promise<VibeGatewayModelId | undefined> {
  if (model === undefined) return undefined;
  const key = model.trim().toLowerCase();
  const requested = Object.hasOwn(VIBE_GATEWAY_ALIASES, key)
    ? (VIBE_GATEWAY_ALIASES[key] as string)
    : key;
  const catalog = await vibeGatewayCatalogue();
  if (catalog.includes(requested)) return requested;
  throw new VibeGatewayModelError(model, catalog);
}

export type VibeGatewayHome = {
  readonly vibeHome: string;
  readonly configPath: string;
  readonly tokenEnvName: typeof VIBE_GATEWAY_TOKEN_ENV;
  /** 0600 file the interactive path spools the token into (argc-free). */
  readonly tokenPath: string;
};

function tomlString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Write a lane-local VIBE_HOME under the lane's run-state (0700/0600). Its
 * only provider targets `<baseUrl>/v1` with `api_key_env_var` naming the
 * token env var — the file carries no secret bytes and the owner's `~/.vibe`
 * is never touched. Returns the home to export as VIBE_HOME.
 */
export async function writeVibeGatewayHome(options: {
  parentDir: string;
  sessionName: string;
  baseUrl: string;
  model?: VibeGatewayModelId | undefined;
}): Promise<VibeGatewayHome> {
  const safeName = options.sessionName.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64) || "vibe-gateway";
  const normalizedBase = options.baseUrl.replace(/\/+$/, "");
  const vibeHome = join(options.parentDir, `${safeName}-vibe-home`);
  mkdirSync(vibeHome, { recursive: true, mode: 0o700 });
  chmodSync(vibeHome, 0o700);
  if (!statSync(vibeHome).isDirectory()) {
    throw new Error("vibe gateway lane requires a local VIBE_HOME directory");
  }
  const catalog = await vibeGatewayCatalogue();
  const activeModel =
    options.model ??
    (catalog.includes(VIBE_GATEWAY_DEFAULT_MODEL)
      ? VIBE_GATEWAY_DEFAULT_MODEL
      : (catalog[0] as VibeGatewayModelId));
  const lines = [
    `active_model = ${tomlString(activeModel)}`,
    "",
    "[[providers]]",
    `name = ${tomlString(VIBE_GATEWAY_PROVIDER)}`,
    `api_base = ${tomlString(`${normalizedBase}/v1`)}`,
    `api_key_env_var = ${tomlString(VIBE_GATEWAY_TOKEN_ENV)}`,
    `backend = "generic"`,
    `api_style = "openai"`,
    "",
  ];
  for (const id of catalog) {
    lines.push(
      "[[models]]",
      `name = ${tomlString(id)}`,
      `provider = ${tomlString(VIBE_GATEWAY_PROVIDER)}`,
      `alias = ${tomlString(id)}`,
      "",
    );
  }
  const configPath = join(vibeHome, "config.toml");
  writeFileSync(configPath, lines.join("\n"), { mode: 0o600, flag: "w" });
  chmodSync(configPath, 0o600);
  return {
    vibeHome,
    configPath,
    tokenEnvName: VIBE_GATEWAY_TOKEN_ENV,
    tokenPath: join(vibeHome, "gateway-token"),
  };
}

/**
 * Spool the lane token into the lane-local home (0600) so a tmux client can
 * name the FILE instead of the value. The wrapper reads it back inside the
 * pane, right before the CLI exec: the secret never reaches argv, and it lives
 * only under the lane's own 0700 home.
 */
export function writeVibeGatewayToken(home: VibeGatewayHome, token: string): string {
  writeFileSync(home.tokenPath, `${token}\n`, { mode: 0o600, flag: "w" });
  chmodSync(home.tokenPath, 0o600);
  return home.tokenPath;
}

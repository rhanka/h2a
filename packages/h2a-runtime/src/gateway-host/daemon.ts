/** Local gateway daemon lifecycle and caller environment. */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { randomBytes } from "node:crypto";
import {
  llmMeshOwnerScopeRef,
  sentropicDir,
  readLlmMeshConfig,
  validateModelRewrites,
  writePrivateMetadata,
  type LlmMeshConfig,
} from "./config-file.js";
import { GATEWAY_PROFILE_MINT_HEADER, gatewayProfileMintSecret } from "./sessions.js";

const ANTHROPIC_GATEWAY_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
] as const;

/**
 * Temporarily replace the H2A gateway lane and return an exact restorer.
 * Direct launches preserve a user-owned ANTHROPIC_API_KEY. Gateway launches
 * hide it from Claude Code because the local gateway authenticates with the
 * opaque AUTH_TOKEN lane instead.
 */
export function replaceAnthropicGatewayEnvironment(
  env: NodeJS.ProcessEnv,
  replacement?: Partial<Record<(typeof ANTHROPIC_GATEWAY_ENV_KEYS)[number], string>>,
): () => void {
  const previous = new Map(
    ANTHROPIC_GATEWAY_ENV_KEYS.map((key) => [key, env[key]] as const),
  );
  for (const key of ANTHROPIC_GATEWAY_ENV_KEYS) {
    if (key !== "ANTHROPIC_API_KEY" || replacement !== undefined) {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(replacement ?? {})) {
    if (value !== undefined) env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  };
}

export function llmMeshPidPath(dir?: string): string {
  return join(dir ?? sentropicDir(), "llm-mesh.pid");
}

export function llmMeshTokenPath(dir?: string): string {
  return join(dir ?? sentropicDir(), "llm-mesh-token.json");
}

export function llmMeshLogPath(config?: LlmMeshConfig, dir?: string): string {
  return config?.logFile ?? join(dir ?? sentropicDir(), "llm-mesh.log");
}

/** Resolve the embedded gateway runtime entry point relative to this package. */
export function gatewayScriptPath(): string {
  const thisFile = fileURLToPath(import.meta.url);
  return join(dirname(thisFile), "host.js");
}

export interface StartResult {
  pid: number;
  port: number;
  gatewayToken: string;
}

export interface StartGatewayOptions {
  readonly verbose?: boolean | undefined;
  readonly clientSessionId?: string | undefined;
  readonly profile?: string | undefined;
  /**
   * Private runtime state root for the PID, session metadata, and gateway log.
   * The public routing configuration and the Sentropic-owned credential facade
   * remain at their normal locations, so an isolated probe can use enrolled
   * accounts without taking over the user's live gateway state.
   */
  readonly stateDir?: string | undefined;
}

/**
 * A gateway session is an account-affinity boundary, so a local CLI session
 * must never inherit a process-wide static identifier. Callers provide the
 * stable tmux/conversation identity when they have one; standalone gateway
 * management gets a fresh ephemeral identity instead.
 */
export function gatewayClientSessionId(clientSessionId?: string): string {
  const supplied = clientSessionId?.trim();
  return supplied || `local-${randomBytes(16).toString("hex")}`;
}

function parsePidHeader(headers: Headers): number | null {
  const raw = headers.get("x-h2a-gateway-pid");
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

type ProbeRunningGatewayResult =
  | { readonly ok: true; readonly pid: number | null; readonly baseUrl: string }
  | { readonly ok: false; readonly portInUse: boolean };

async function probeRunningGateway(
  port: number,
  timeoutMs = 1_500,
): Promise<ProbeRunningGatewayResult> {
  if (await listenerReleased(port)) {
    return { ok: false, portInUse: false };
  }
  const baseUrl = `http://localhost:${port}`;
  try {
    let resp = await fetch(`${baseUrl}/readyz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status === 404) {
      resp = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
    }
    if (!resp.ok) return { ok: false, portInUse: true };
    return { ok: true, pid: parsePidHeader(resp.headers), baseUrl };
  } catch {
    return { ok: false, portInUse: true };
  }
}

async function mintGatewaySessionToken(
  baseUrl: string,
  clientSessionId: string | undefined,
  workspaceId: string,
  profile?: string,
): Promise<string | null> {
  try {
    const sessionResp = await fetch(`${baseUrl}/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(profile ? { [GATEWAY_PROFILE_MINT_HEADER]: gatewayProfileMintSecret() } : {}) },
      body: JSON.stringify({
        sessionId: gatewayClientSessionId(clientSessionId),
        clientSessionId,
        workspaceId,
        ...(profile ? { profile } : {}),
      }),
    });
    if (!sessionResp.ok) return null;
    const session = (await sessionResp.json()) as { gatewayToken?: string };
    return typeof session.gatewayToken === "string" && session.gatewayToken
      ? session.gatewayToken
      : null;
  } catch {
    return null;
  }
}

function loopbackPortFromBaseUrl(baseUrl: string): number | null {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") return null;
    const port = Number.parseInt(parsed.port || (parsed.protocol === "https:" ? "443" : "80"), 10);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

/**
 * Start the llm-gateway as a detached background process.
 * Detects and reuses an already running healthy gateway on the target port
 * instead of spawning a duplicate that crashes with EADDRINUSE.
 * Returns the PID, port, and a gw-token for Claude Code.
 */
export async function startGateway(
  config: LlmMeshConfig,
  opts: StartGatewayOptions = {},
): Promise<StartResult> {
  // Validate in the parent: the child would only log the named entry and
  // the caller would see an opaque readiness timeout.
  validateModelRewrites(config.modelRewrites);
  const port = config.port ?? 3002;
  const stateDir = opts.stateDir;
  const baseUrl = `http://localhost:${port}`;

  // Detect an already running gateway on this port before spawning a duplicate.
  const existing = await probeRunningGateway(port);
  if (existing.ok) {
    const existingToken = await mintGatewaySessionToken(
      existing.baseUrl,
      opts.clientSessionId,
      process.cwd(),
      opts.profile,
    );
    if (!existingToken) {
      throw new Error(
        `Port ${port} is already in use by another process (not a healthy h2a gateway)`,
      );
    }
    const livePid = existing.pid ?? readGatewayPid(stateDir) ?? 0;
    if (livePid > 0) {
      mkdirSync(stateDir ?? sentropicDir(), { recursive: true });
      writeFileSync(llmMeshPidPath(stateDir), String(livePid) + "\n");
      writePrivateMetadata(llmMeshTokenPath(stateDir), {
        baseUrl: existing.baseUrl,
        pid: livePid,
      });
    }
    return { pid: livePid, port, gatewayToken: existingToken };
  }
  if (existing.portInUse) {
    throw new Error(
      `Port ${port} is already in use by another process (not a healthy h2a gateway)`,
    );
  }

  // An explicitly isolated state root must not inherit a live gateway's log.
  const logFile = stateDir ? llmMeshLogPath(undefined, stateDir) : llmMeshLogPath(config);
  const gatewayScript = gatewayScriptPath();

  if (!existsSync(gatewayScript)) {
    throw new Error(
      `Gateway script not found: ${gatewayScript}\n` +
        `Run \`npm run build -w @sentropic/remote-cli\` first.`,
    );
  }

  mkdirSync(stateDir ?? sentropicDir(), { recursive: true });

  const gatewayEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    H2A_LLM_MESH_OWNER_SCOPE: llmMeshOwnerScopeRef(),
    ...(config.routing
      ? { H2A_LLM_MESH_ROUTING_JSON: JSON.stringify(config.routing) }
      : {}),
  };

  // Start detached, piping stdout+stderr to logFile
  const { openSync } = await import("node:fs");
  const logFd = openSync(logFile, "a");
  const child = spawn("node", [gatewayScript], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: gatewayEnv,
  });
  child.unref();
  const spawnedPid = child.pid!;

  // Wait for the gateway to be ready and prefer the live listener's PID if a
  // concurrent start raced and won the port.
  const readyPid = await waitForHealthInternal(baseUrl, 10_000);
  const pid = readyPid ?? spawnedPid;

  // Write PID file
  writeFileSync(llmMeshPidPath(stateDir), String(pid) + "\n");

  // Acquire a session token
  const sessionResp = await fetch(`${baseUrl}/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(opts.profile ? { [GATEWAY_PROFILE_MINT_HEADER]: gatewayProfileMintSecret() } : {}) },
    body: JSON.stringify({
      sessionId: gatewayClientSessionId(opts.clientSessionId),
      clientSessionId: opts.clientSessionId,
      workspaceId: process.cwd(),
      ...(opts.profile ? { profile: opts.profile } : {}),
    }),
  });
  if (!sessionResp.ok) {
    throw new Error(`Session acquisition failed: ${sessionResp.status}`);
  }
  const session = (await sessionResp.json()) as { gatewayToken?: string };
  const gatewayToken = session.gatewayToken;
  if (!gatewayToken) throw new Error("No gatewayToken in session response");

  // Persist only process metadata. The opaque bearer remains process-local and
  // is reacquired for each caller affinity.
  writePrivateMetadata(llmMeshTokenPath(stateDir), {
    baseUrl,
    pid,
  });

  return { pid, port, gatewayToken };
}

async function waitForHealthInternal(baseUrl: string, timeoutMs: number): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${baseUrl}/readyz`, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
      if (resp.ok) return parsePidHeader(resp.headers);
      if (resp.status === 404) {
        process.stderr.write("[h2a] older daemon readiness fallback: /health (no /readyz endpoint)\n");
        const legacy = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
        if (legacy.ok) return parsePidHeader(legacy.headers);
      }
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Gateway did not become ready within ${timeoutMs}ms`);
}

export async function waitForHealth(baseUrl: string, timeoutMs: number): Promise<void> {
  await waitForHealthInternal(baseUrl, timeoutMs);
}

/** Read the running gateway's PID. Returns null if not running. */
export function readGatewayPid(dir?: string): number | null {
  try {
    const raw = readFileSync(llmMeshPidPath(dir), "utf8").trim();
    const pid = parseInt(raw, 10);
    if (isNaN(pid)) return null;
    // Check if the process is still alive
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

interface LlmMeshTokenFile {
  baseUrl: string;
  pid: number;
}

function configuredGatewayBaseUrl(dir?: string): string | null {
  const config = readLlmMeshConfig(dir);
  if (!config) return null;
  return `http://localhost:${config.port ?? 3002}`;
}

/**
 * Acquire a fresh in-memory gateway token from the running local gateway.
 * Gateway tokens are intentionally not durable. The runtime metadata file
 * contains only the base URL and PID; every caller reacquires its own bearer.
 */
export async function acquireLlmMeshSessionEnv(
  dir?: string,
  clientSessionId?: string,
  profile?: string,
): Promise<{
  ANTHROPIC_BASE_URL: string;
  ANTHROPIC_AUTH_TOKEN: string;
} | null> {
  try {
    let baseUrl: string | undefined;
    let pid: number | undefined;
    try {
      const raw = readFileSync(llmMeshTokenPath(dir), "utf8");
      const tokenFile = JSON.parse(raw) as LlmMeshTokenFile;
      baseUrl = tokenFile.baseUrl;
      pid = tokenFile.pid;
    } catch {
      baseUrl = configuredGatewayBaseUrl(dir) ?? undefined;
      pid = readGatewayPid(dir) ?? undefined;
    }
    let pidAlive = false;
    if (baseUrl && pid) {
      try {
        process.kill(pid, 0);
        pidAlive = true;
      } catch {
        pidAlive = false;
      }
    }
    const workspaceId = dir ?? process.cwd();
    if (!pidAlive) {
      // Recover when the PID file is stale (e.g. from an earlier duplicate
      // start) while a healthy gateway is still listening on the loopback port.
      const fallbackBase = baseUrl ?? configuredGatewayBaseUrl(dir) ?? undefined;
      const port = fallbackBase ? loopbackPortFromBaseUrl(fallbackBase) : null;
      if (!port) return null;
      const probe = await probeRunningGateway(port);
      if (!probe.ok) return null;
      const gatewayToken = await mintGatewaySessionToken(
        probe.baseUrl,
        clientSessionId,
        workspaceId,
        profile,
      );
      if (!gatewayToken) return null;
      if (probe.pid) {
        try {
          writeFileSync(llmMeshPidPath(dir), String(probe.pid) + "\n");
          writePrivateMetadata(llmMeshTokenPath(dir), {
            baseUrl: probe.baseUrl,
            pid: probe.pid,
          });
        } catch {
          // Best-effort metadata repair
        }
      }
      return {
        ANTHROPIC_BASE_URL: probe.baseUrl,
        ANTHROPIC_AUTH_TOKEN: gatewayToken,
      };
    }
    const sessionResp = await fetch(`${baseUrl}/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(profile ? { [GATEWAY_PROFILE_MINT_HEADER]: gatewayProfileMintSecret() } : {}) },
      body: JSON.stringify({
        sessionId: gatewayClientSessionId(clientSessionId),
        clientSessionId,
        workspaceId,
        ...(profile ? { profile } : {}),
      }),
    });
    if (!sessionResp.ok) return null;
    const session = (await sessionResp.json()) as { gatewayToken?: string };
    if (!session.gatewayToken) return null;
    return {
      ANTHROPIC_BASE_URL: baseUrl!,
      ANTHROPIC_AUTH_TOKEN: session.gatewayToken,
    };
  } catch {
    return null;
  }
}

export type LocalGatewayModelsCheckResult =
  | Readonly<{ ok: true; baseUrl: string; modelCount: number }>
  | Readonly<{ ok: false; baseUrl?: string; reason: string }>;

/**
 * Verify that the local llm-mesh gateway is reachable and serves at least one
 * model on `/v1/models` (non-empty `data` list). Never prints or includes any
 * gateway bearer token in its return value or error reasons.
 */
export async function checkLocalGatewayModels(
  options: {
    dir?: string;
    baseUrl?: string;
    token?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<LocalGatewayModelsCheckResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  let baseUrl = options.baseUrl;
  let token = options.token;

  if (!baseUrl) {
    const acquired = await acquireLlmMeshSessionEnv(
      options.dir,
      "h2a-restart-preflight",
    );
    if (!acquired) {
      return {
        ok: false,
        reason:
          "local llm-mesh gateway is not running or unreachable; start it with `h2a llm-mesh start` and enroll an account before switching --gw on",
      };
    }
    baseUrl = acquired.ANTHROPIC_BASE_URL;
    token = acquired.ANTHROPIC_AUTH_TOKEN;
  }

  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (token) {
    headers["x-api-key"] = token;
    headers["authorization"] = `Bearer ${token}`;
  }

  let resp: Response;
  try {
    resp = await fetchFn(`${normalizedBase}/v1/models`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      baseUrl: normalizedBase,
      reason: `local llm-mesh gateway at ${normalizedBase} failed /v1/models check (${detail})`,
    };
  }

  if (!resp.ok) {
    return {
      ok: false,
      baseUrl: normalizedBase,
      reason: `local llm-mesh gateway at ${normalizedBase} rejected /v1/models (HTTP ${resp.status})`,
    };
  }

  let body: unknown;
  try {
    body = await resp.json();
  } catch {
    return {
      ok: false,
      baseUrl: normalizedBase,
      reason: `local llm-mesh gateway at ${normalizedBase} returned invalid JSON from /v1/models`,
    };
  }

  const data =
    typeof body === "object" &&
    body !== null &&
    Array.isArray((body as { data?: unknown }).data)
      ? (body as { data: unknown[] }).data
      : null;

  if (!data || data.length === 0) {
    return {
      ok: false,
      baseUrl: normalizedBase,
      reason: `local llm-mesh gateway at ${normalizedBase} serves no models (/v1/models returned empty list); enroll an account before switching --gw on`,
    };
  }

  return { ok: true, baseUrl: normalizedBase, modelCount: data.length };
}

/** Whether the old listener still accepts loopback connections. */
async function listenerReleased(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (released: boolean) => { socket.destroy(); resolve(released); };
    socket.once("connect", () => finish(false));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
    socket.setTimeout(200, () => finish(false));
  });
}

/** Stop and await process exit AND listener release before removing the PID. */
export async function stopGateway(dir?: string, timeoutMs = 5000): Promise<{ stopped: boolean; pid?: number }> {
  const pid = readGatewayPid(dir);
  if (!pid) return { stopped: false };
  let port = readLlmMeshConfig(dir)?.port ?? 3002;
  try {
    const metadata = JSON.parse(readFileSync(llmMeshTokenPath(dir), "utf8")) as LlmMeshTokenFile;
    port = Number(new URL(metadata.baseUrl).port) || port;
  } catch { /* Older daemons may have only the public config and PID. */ }
  try { process.kill(pid, "SIGTERM"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let exited = false;
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      exited = true;
    }
    if (exited && await listenerReleased(port)) {
      try { unlinkSync(llmMeshPidPath(dir)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return { stopped: true, pid };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Gateway shutdown timed out after ${timeoutMs}ms (pid ${pid}, port ${port}); PID retained`);
}

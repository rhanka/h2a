/**
 * `h2a cluster …` end to end against a LOCAL fake authorization server + MCP resource server
 * (two loopback HTTP servers, two origins).
 *
 * The fake AS behaves like the sentropic AS for the `h2a-cli` registration (sentropic
 * api/src/scripts/oauth-register-client.ts H2A_CLI_PRESET; packages/auth-hono authorize, token
 * and well-known handlers): a port-less loopback redirect (any port), PKCE S256, single-use code,
 * redirect_uri echo, RFC 8707 resource, RFC 9207 iss on the response; requested scopes checked
 * against the CLIENT's allowed scopes (not scopes_supported); offline_access and the
 * refresh_token grant advertised only by a discovery that names a refresh-eligible client_id;
 * rotating refresh tokens with reuse detection (the whole family is revoked), a refresh whose
 * resource is not the one the grant was sealed with refused (refresh-handler); an id_token only
 * when openid is requested.
 *
 * The fake RS behaves like the sentropic MCP dispatch with the workspaces_list host tool
 * (api/src/services/mcp/registry-dispatch.ts and artifacts/transport.ts on
 * feat/mcp-workspaces-list): bearer, tid and per-method scope checks; registry tools listed only
 * for a workspace the account can read; workspaces_list with closed arguments, sorted by name
 * then ref; a tool-level access_denied for a workspace the account cannot read or publish to.
 * Like train 1b (sentropic c968b8d16, api/src/routes/namespaces/mcp.ts authenticate), it checks
 * membership at authentication: the workspace a request binds (its workspaceRef, else the default
 * one, the most recent membership) must be one the account is a member of, else 403 -32003
 * access_denied — so a removed member is refused on the stale workspaceRef itself.
 *
 * Every secret the fake mints (authorization code, access token, refresh token, id_token
 * signature) carries SENTINEL, every failure body it can return carries SENTINEL too, and the
 * code verifier the client sends is recorded: the sentinel suite asserts none of them ever
 * reaches stdout, stderr or a thrown error.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DamagedAuthFileError, authFilePath, readAuth, serverKey, writeAuth } from "./auth-token.js";
import { type SentropicCliDeps } from "./cli.js";
import { loadClusterRegistry, registerClusterCommand } from "./cluster-registry.js";
import { pkceChallengeS256 } from "./enroll-flow.js";
import { openMcpSession } from "./mcp-client.js";
import { discoverAuthorizationServer, startLoopbackReceiver } from "./oauth-pkce.js";
import {
  SENTROPIC_ENVIRONMENTS,
  assertDeclaredResourceServer,
  parseSentropicUserConfig,
  requireClientId,
  resolvePublishConfig,
  type SentropicPublishConfig,
} from "./publish-config.js";
import { SentropicWorkspaceAccessError, publicErrorMessage } from "./publish-errors.js";
import { bindingFilePath, bindingsDir, readBinding, writeBinding } from "./workspace-binding.js";

const SENTINEL = "zzSENTINELzz";
const CLIENT_ID = "h2a-cli";
/** Scopes the preprod h2a-cli registration lets this client request. */
const CLIENT_ALLOWED_SCOPES = [
  "mcp:discover", "mcp:resources:read", "mcp:tools:invoke", "immo:artifacts:read", "immo:artifacts:write", "offline_access",
];
/** One token, one audience: the sentropic MCP server checks the mcp:* scopes only. */
const PUBLISH_SCOPES = ["mcp:discover", "mcp:resources:read", "mcp:tools:invoke"];
const PREPROD_SCOPES = ["mcp:discover", "mcp:tools:invoke"];
const SUBJECT = "user-0b9c8f1e";
const TENANT = "tenant-acme";
const LOCAL_WS = `ws:${"c".repeat(64)}`;
const HOUR = 3_600_000;
const BOUND = "ws-sentropic-1";

const b64json = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const mint = (prefix: string): string => `${prefix}-${SENTINEL}-${randomBytes(12).toString("base64url")}`;
const jwt = (claims: Record<string, unknown>): string =>
  `${b64json({ alg: "EdDSA", typ: "JWT" })}.${b64json(claims)}.${SENTINEL}${randomBytes(16).toString("base64url")}`;

interface DirectoryEntry {
  workspaceRef: string;
  name: string;
  role: "viewer" | "commenter" | "editor" | "admin";
  publishable: boolean;
}

/** What workspaces_list finds readable for the account by default. */
const DIRECTORY: readonly DirectoryEntry[] = Object.freeze([
  { workspaceRef: BOUND, name: "Sentropic one", role: "editor", publishable: true },
  { workspaceRef: "ws-viewer", name: "Read only", role: "viewer", publishable: false },
]);

const WORKSPACES_LIST = { name: "workspaces_list", inputSchema: { type: "object", properties: {}, additionalProperties: false } };
const REGISTRY_TOOLS = [{ name: "artifacts_list", inputSchema: {} }, { name: "artifacts_publish", inputSchema: {} }];

interface FakeOptions {
  /** h2a-cli is refresh-eligible: its discovery advertises offline_access + refresh_token, refresh tokens rotate. */
  refresh?: boolean;
  /** the tid claim; null = none (multi-org account without a selection). */
  tid?: string | null;
  /** the sub claim (default SUBJECT). */
  sub?: string;
  accessTtlSeconds?: number;
  /** the scope the token endpoint grants instead of the requested one. */
  grantedScope?: string;
  /** access token claims overridden (consistency checks). */
  accessClaims?: Record<string, unknown>;
  /** issue an id_token although openid was not requested. */
  idTokenAlways?: boolean;
  /** the id_token carries this nonce instead of the requested one. */
  nonceOverride?: string;
  /** the iss on the authorization response; null = omitted. */
  iss?: string | null;
  redirectAllowed?: (uri: string) => boolean;
  refuseRefresh?: boolean;
  deny?: boolean;
  tokenFailure?: "500" | "malformed";
  revokeFailure?: boolean;
  /** the workspaces the account can read now (workspaces_list, registry tools); default DIRECTORY. */
  directory?: readonly DirectoryEntry[];
  /**
   * the workspaces the account is a member of (train 1b: resolveMemberWorkspace at
   * authentication); default the directory's, in order. The workspace a request binds — its
   * params.workspaceRef, or else the default one (the first member) — outside them is refused:
   * 403 -32003 access_denied on tools/list and on every tools/call. The host tool ignores a
   * workspaceRef and binds the default one, so it is refused only for an account with no member
   * workspace at all.
   */
  members?: readonly string[];
  /**
   * the RS advertises and serves the workspaces_list host tool (default true). false = sentropic
   * main before train 1b: no host tool, no membership check at authentication, and tools/list
   * for a workspace the account cannot bind (the default one included) answers the catch-all
   * JSON-RPC -32603 Internal error.
   */
  workspacesTool?: boolean;
  /** the workspace the server falls back to without params.workspaceRef (default: the first member; BOUND before train 1b). */
  defaultWorkspace?: string;
  /** workspaces_list finds the current credential unreadable: 403 -32003. */
  directoryDenied?: boolean;
  /** a workspace-bound tools/call is refused at authentication: 403 -32003 access_denied. */
  callDenied?: boolean;
  rsFailure?: "500";
  /** custom MCP pathname on the RS origin (default `/api/v1/mcp`). */
  mcpPath?: string;
}

interface CodeGrant {
  challenge: string;
  redirectUri: string;
  nonce: string | null;
  scope: string;
  resource: string | null;
  used: boolean;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const noArguments = (value: unknown): boolean => value === undefined || (isRecord(value) && Object.keys(value).length === 0);

class FakeSentropic {
  readonly discoveryRequests: URLSearchParams[] = [];
  readonly authorizeRequests: URLSearchParams[] = [];
  readonly tokenRequests: URLSearchParams[] = [];
  readonly revokeRequests: URLSearchParams[] = [];
  readonly rsRequests: Array<{ authorization: string | undefined; body: Record<string, unknown> }> = [];
  readonly accessTokens = new Map<string, { exp: number; active: boolean; scopes: string[]; tid: string | undefined }>();
  readonly refreshTokens = new Map<string, { active: boolean; scope: string; resource: string }>();
  private readonly codes = new Map<string, CodeGrant>();
  private readonly mountedRs = new Map<string, FakeSentropic>();
  private as: Server | undefined;
  private rs: Server | undefined;
  asUrl = "";
  mcpUrl = "";

  constructor(readonly opts: FakeOptions = {}) {}

  /** Share this fake's RS origin with another fake at `mcpPath` (for same-origin multi-federation tests). */
  mountSameOriginRs(mcpPath: string, other: FakeSentropic): void {
    other.opts.mcpPath = mcpPath;
    other.mcpUrl = `${new URL(this.mcpUrl).origin}${mcpPath}`;
    this.mountedRs.set(mcpPath, other);
  }

  get directory(): readonly DirectoryEntry[] {
    return this.opts.directory ?? DIRECTORY;
  }

  get members(): readonly string[] {
    return this.opts.members ?? this.directory.map((entry) => entry.workspaceRef);
  }

  /** The params of every tools/call the RS received, in order. */
  get toolCalls(): Array<Record<string, unknown>> {
    return this.rsRequests.filter((r) => r.body.method === "tools/call").map((r) => (isRecord(r.body.params) ? r.body.params : {}));
  }

  async start(): Promise<this> {
    this.as = createServer((req, res) => void this.onAs(req, res));
    this.rs = createServer((req, res) => void this.onRs(req, res));
    await new Promise<void>((r) => this.as!.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => this.rs!.listen(0, "127.0.0.1", r));
    this.asUrl = `http://127.0.0.1:${(this.as.address() as { port: number }).port}`;
    this.mcpUrl = `http://127.0.0.1:${(this.rs.address() as { port: number }).port}/api/v1/mcp`;
    return this;
  }

  async stop(): Promise<void> {
    for (const server of [this.as, this.rs]) {
      if (!server) continue;
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  env(dir: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    return {
      H2A_SENTROPIC_ISSUER: this.asUrl,
      H2A_SENTROPIC_MCP_URL: this.mcpUrl,
      H2A_SENTROPIC_CLIENT_ID: CLIENT_ID,
      H2A_SENTROPIC_HOME: dir,
      ...extra,
    };
  }

  private async onAs(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.asUrl);
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      this.discoveryRequests.push(url.searchParams);
      // wellknown-handler: refresh is advertised per client, for ?client_id=<refresh-eligible>.
      const eligible = this.opts.refresh === true && url.searchParams.get("client_id") === CLIENT_ID;
      return json(res, 200, {
        issuer: this.asUrl,
        authorization_endpoint: `${this.asUrl}/api/v1/auth/oauth/authorize`,
        token_endpoint: `${this.asUrl}/api/v1/auth/oauth/token`,
        revocation_endpoint: `${this.asUrl}/api/v1/auth/oauth/revoke`,
        scopes_supported: [
          "openid", "profile", "email", "mcp:discover", "mcp:resources:read", "mcp:tools:invoke", "immo:read", "immo:search",
          "immo:documents:read", "immo:artifacts:read", "immo:artifacts:write", ...(eligible ? ["offline_access"] : []),
        ],
        grant_types_supported: ["authorization_code", "client_credentials", ...(eligible ? ["refresh_token"] : [])],
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
      });
    }
    if (url.pathname === "/api/v1/auth/oauth/authorize") return this.authorize(url.searchParams, res);
    if (url.pathname === "/api/v1/auth/oauth/token" && req.method === "POST") {
      return this.token(new URLSearchParams(await readBody(req)), res);
    }
    if (url.pathname === "/api/v1/auth/oauth/revoke" && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req));
      this.revokeRequests.push(form);
      if (this.opts.revokeFailure) return json(res, 500, { error: "server_error", detail: SENTINEL });
      const token = form.get("token") ?? "";
      const at = this.accessTokens.get(token);
      if (at) at.active = false;
      const rt = this.refreshTokens.get(token);
      if (rt) rt.active = false;
      return json(res, 200, { success: true });
    }
    return json(res, 404, { error: "not_found" });
  }

  private authorize(q: URLSearchParams, res: ServerResponse): void {
    this.authorizeRequests.push(q);
    const redirectUri = q.get("redirect_uri") ?? "";
    // Registered port-less (http://127.0.0.1/callback): any loopback port is accepted (RFC 8252 §7.3).
    const allowed = this.opts.redirectAllowed ?? ((uri: string) => /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(uri));
    if (q.get("client_id") !== CLIENT_ID || !allowed(redirectUri)) {
      // The real AS answers an unregistered redirect with an error page and NEVER redirects.
      return json(res, 400, { error: "invalid_request", error_description: "redirect_uri is not registered" });
    }
    const back = (params: Record<string, string>): void => {
      const target = new URL(redirectUri);
      for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
      const state = q.get("state");
      if (state !== null) target.searchParams.set("state", state);
      if (this.opts.iss !== null) target.searchParams.set("iss", this.opts.iss ?? this.asUrl);
      res.writeHead(302, { location: target.toString() });
      res.end();
    };
    if (this.opts.deny) return back({ error: "access_denied", error_description: `denied ${SENTINEL}` });
    if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) {
      return back({ error: "invalid_request" });
    }
    // validateScope: offline_access for a refresh-eligible client only, and every scope inside
    // the CLIENT's allowed scopes — scopes_supported is descriptive and decides nothing.
    const scopes = (q.get("scope") ?? "").split(" ").filter(Boolean);
    if (scopes.includes("offline_access") && !this.opts.refresh) return back({ error: "invalid_scope" });
    if (scopes.some((s) => !CLIENT_ALLOWED_SCOPES.includes(s))) return back({ error: "invalid_scope" });
    if (q.get("resource") !== this.mcpUrl) return back({ error: "invalid_target" });
    const code = mint("code");
    this.codes.set(code, {
      challenge: q.get("code_challenge") ?? "",
      redirectUri,
      nonce: q.get("nonce"),
      scope: scopes.join(" "),
      resource: q.get("resource"),
      used: false,
    });
    back({ code });
  }

  /** A valid pair minted outside any request: what ANOTHER h2a process would hold after its own refresh. */
  mintPair(scope: string): { accessToken: string; refreshToken: string } {
    const body = this.mint(scope, null, this.mcpUrl);
    return { accessToken: body.access_token as string, refreshToken: body.refresh_token as string };
  }

  private issue(scope: string, nonce: string | null, resource: string, res: ServerResponse): void {
    json(res, 200, this.mint(scope, nonce, resource), { "cache-control": "no-store" });
  }

  /** `resource` is the one the grant was sealed with at the authorize step. */
  private mint(scope: string, nonce: string | null, resource: string): Record<string, unknown> {
    const ttl = this.opts.accessTtlSeconds ?? 3600;
    const now = Math.floor(Date.now() / 1000);
    const tid = this.opts.tid === undefined ? TENANT : this.opts.tid;
    const sub = this.opts.sub ?? SUBJECT;
    const granted = this.opts.grantedScope ?? scope;
    const accessToken = jwt({
      iss: this.asUrl, sub, aud: this.mcpUrl, exp: now + ttl, iat: now, jti: randomBytes(8).toString("hex"),
      scope: granted, client_id: CLIENT_ID, ...(tid ? { tid } : {}), ...this.opts.accessClaims,
    });
    this.accessTokens.set(accessToken, { exp: now + ttl, active: true, scopes: granted.split(" ").filter(Boolean), tid: tid ?? undefined });
    const body: Record<string, unknown> = { access_token: accessToken, token_type: "Bearer", expires_in: ttl, scope: granted };
    // token-handler: an id_token only when openid was granted.
    if (scope.split(" ").includes("openid") || this.opts.idTokenAlways) {
      const idNonce = this.opts.nonceOverride ?? nonce;
      body.id_token = jwt({
        iss: this.asUrl, aud: CLIENT_ID, sub, exp: now + 3600, iat: now, ...(idNonce ? { nonce: idNonce } : {}), ...(tid ? { tid } : {}),
      });
    }
    if (this.opts.refresh && scope.split(" ").includes("offline_access")) {
      const refreshToken = mint("rt");
      this.refreshTokens.set(refreshToken, { active: true, scope, resource });
      body.refresh_token = refreshToken;
    }
    return body;
  }

  private token(form: URLSearchParams, res: ServerResponse): void {
    this.tokenRequests.push(form);
    if (this.opts.tokenFailure === "500") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`internal error ${SENTINEL}`);
      return;
    }
    if (this.opts.tokenFailure === "malformed") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"access_token": "${SENTINEL}`);
      return;
    }
    const invalid = (detail: string) => json(res, 400, { error: "invalid_grant", error_description: `${detail} ${SENTINEL}` });
    if (form.get("client_id") !== CLIENT_ID) return json(res, 401, { error: "invalid_client" });
    if (form.get("grant_type") === "authorization_code") {
      const grant = this.codes.get(form.get("code") ?? "");
      if (!grant || grant.used) return invalid("code is invalid or already used");
      grant.used = true;
      if (form.get("redirect_uri") !== grant.redirectUri) return invalid("redirect_uri mismatch");
      const verifier = form.get("code_verifier") ?? "";
      if (createHash("sha256").update(verifier).digest("base64url") !== grant.challenge) return invalid("PKCE failed");
      const resource = form.get("resource");
      if (resource !== null && resource !== grant.resource) return invalid("resource mismatch");
      return this.issue(grant.scope, grant.nonce, grant.resource ?? this.mcpUrl, res);
    }
    if (form.get("grant_type") === "refresh_token" && this.opts.refresh) {
      const presented = form.get("refresh_token") ?? "";
      if (this.opts.refuseRefresh) return invalid(`refresh token ${presented} revoked`);
      const rt = this.refreshTokens.get(presented);
      if (!rt) return invalid("unknown refresh token");
      if (!rt.active) {
        for (const other of this.refreshTokens.values()) other.active = false; // reuse detected: revoke the family
        return invalid("refresh token reuse detected");
      }
      // refresh-handler: one resource at most, and the one the grant was sealed with (before the
      // token is consumed).
      const resources = form.getAll("resource");
      if (resources.length > 1) return json(res, 400, { error: "invalid_target", error_description: `one resource ${SENTINEL}` });
      if (resources.length === 1 && resources[0] !== rt.resource) return invalid("resource does not match the original grant");
      rt.active = false; // rotation: a refresh token is good for one refresh
      return this.issue(rt.scope, null, rt.resource, res);
    }
    return json(res, 400, { error: "unsupported_grant_type" });
  }

  private async onRs(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://rs.invalid");
    const mounted = this.mountedRs.get(url.pathname);
    if (mounted) return mounted.onRs(req, res);
    const raw = await readBody(req);
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      /* recorded as empty */
    }
    this.rsRequests.push({ authorization: req.headers.authorization, body });
    const expectedPath = this.opts.mcpPath ?? "/api/v1/mcp";
    if (url.pathname !== expectedPath || req.method !== "POST") return json(res, 404, { error: "not_found" });
    if (this.opts.rsFailure === "500") return json(res, 500, { error: "server_error", detail: SENTINEL });
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const at = bearer ? this.accessTokens.get(bearer) : undefined;
    if (!at || !at.active || at.exp * 1000 <= Date.now()) {
      return json(res, 401, { error: "invalid_token", detail: SENTINEL }, {
        "www-authenticate": `Bearer error="invalid_token", resource_metadata="http://rs.invalid/.well-known/oauth-protected-resource/api/v1/mcp"`,
      });
    }
    const id = body.id ?? null;
    if (body.method === "initialize") {
      return json(res, 200, { jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake" } } }, { "mcp-session-id": "sess-1" });
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    const params = isRecord(body.params) ? body.params : {};
    const rpcError = (status: number, code: number, message: string, headers: Record<string, string> = {}): void =>
      json(res, status, { jsonrpc: "2.0", id, error: { code, message, data: { detail: SENTINEL } } }, headers);
    const scopeRefused = (scope: string): void =>
      rpcError(403, -32003, "insufficient_scope", { "www-authenticate": `Bearer error="insufficient_scope", scope="${scope}"` });
    const toolResult = (payload: unknown, isError: boolean): void =>
      json(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError } });
    const train1b = this.opts.workspacesTool !== false;
    const hostTool = body.method === "tools/call" && params.name === "workspaces_list" && train1b;
    // The workspace a request binds: params.workspaceRef (ignored by the host tool, which binds
    // none), else a default. Train 1b (mcp.ts authenticate → resolveMemberWorkspace) honours it
    // for a member only, its default being the most recent membership; sentropic main before it
    // falls back to a default of its own choosing, with no membership check.
    const requested = typeof params.workspaceRef === "string" && !hostTool ? params.workspaceRef : undefined;
    const workspace = requested ?? this.opts.defaultWorkspace ?? (train1b ? this.members[0] : BOUND);
    const member = workspace !== undefined && this.members.includes(workspace);
    const readable = this.directory.find((entry) => entry.workspaceRef === workspace);
    if (body.method === "tools/list") {
      if (!at.scopes.includes("mcp:discover")) return scopeRefused("mcp:discover");
      if (!at.tid) return rpcError(403, -32003, "access_denied");
      // Train 1b: a non-member workspace (or no default one) is refused at authentication.
      if (train1b && !member) return rpcError(403, -32003, "access_denied");
      if (!readable && !train1b) {
        // sentropic main: discover binds the workspace, and the throw becomes the catch-all -32603.
        return json(res, 200, { jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } });
      }
      return json(res, 200, { jsonrpc: "2.0", id, result: { tools: [
        // transport.discover: no bindable workspace hides the registry tools, the host tool stays.
        ...(readable ? REGISTRY_TOOLS : []),
        ...(train1b ? [WORKSPACES_LIST] : []),
      ] } });
    }
    if (body.method === "tools/call" && typeof params.name === "string") {
      if (hostTool && !noArguments(params.arguments)) return rpcError(400, -32600, "invalid_request");
      if (!at.scopes.includes("mcp:tools:invoke")) return scopeRefused("mcp:tools:invoke");
      if (!at.tid) return rpcError(403, -32003, "access_denied");
      if (train1b && !member) return rpcError(403, -32003, "access_denied");
      if (hostTool) {
        if (this.opts.directoryDenied) return rpcError(403, -32003, "access_denied");
        const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
        const workspaces = [...this.directory].sort((a, b) => order(a.name, b.name) || order(a.workspaceRef, b.workspaceRef));
        return toolResult({ workspaces }, false);
      }
      if (this.opts.callDenied) return rpcError(403, -32003, "access_denied");
      // transport.invoke: an unknown tool, an unreadable workspace or a write without publish
      // rights is a tool-level access_denied.
      const known = REGISTRY_TOOLS.some((tool) => tool.name === params.name);
      if (!known || !readable || (params.name === "artifacts_publish" && !readable.publishable)) {
        return toolResult({ error: "access_denied", detail: SENTINEL }, true);
      }
      return toolResult({ ok: true, workspaceRef: workspace }, false);
    }
    return json(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
  }
}

/** A browser that follows the authorize redirect to the loopback callback. */
function simulatedBrowser(opts: {
  tamper?: (callback: URL) => URL;
  before?: (callback: URL) => Promise<void>;
} = {}) {
  const callbacks: URL[] = [];
  const open = (url: string): boolean => {
    void (async () => {
      const res = await fetch(url, { redirect: "manual" });
      await res.text();
      const location = res.headers.get("location");
      if (!location) return; // the authorization server showed an error page
      let callback = new URL(location);
      if (opts.before) await opts.before(callback);
      if (opts.tamper) callback = opts.tamper(callback);
      callbacks.push(callback);
      await fetch(callback, { redirect: "manual" }).then((r) => r.text()).catch(() => undefined);
    })();
    return true;
  };
  return { open, callbacks };
}

/** One raw HTTP exchange on the loopback receiver (a request target no fetch would send). */
function rawRequest(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = connect(port, "127.0.0.1");
    socket.setTimeout(2000, () => socket.destroy());
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
    socket.write(text);
  });
}

interface CliRun {
  code: number;
  out: string;
  err: string;
  thrown: unknown;
}

const fakes: FakeSentropic[] = [];
const runs: CliRun[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.stop()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fake(opts: FakeOptions = {}): Promise<FakeSentropic> {
  const f = await new FakeSentropic(opts).start();
  fakes.push(f);
  return f;
}

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "h2a-sentropic-cli-"));
  dirs.push(dir);
  return dir;
}

function writeUserConfig(home: string, content: unknown): string {
  const cfgDir = join(home, ".config", "sentropic", "h2a");
  mkdirSync(cfgDir, { recursive: true });
  const path = join(cfgDir, "config.json");
  writeFileSync(path, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, "utf8");
  return path;
}

async function runCli(args: string[], deps: Partial<SentropicCliDeps>): Promise<CliRun> {
  const out: string[] = [];
  const err: string[] = [];
  let code = 0;
  let thrown: unknown;
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: (s) => out.push(s), writeErr: (s) => err.push(s) });
  const userErr = deps.err;
  const defaultHome = deps.env?.H2A_SENTROPIC_HOME ?? freshDir();
  const registryPath = join(defaultHome, "clusters.json");
  // `h2a cluster login` resolves --cluster > default cluster > error: these tests target the
  // built-in preprod federation, so the registry defaults to it (the file stays in the temp home).
  const registry = loadClusterRegistry(registryPath);
  if (registry.defaultAlias === null) {
    writeFileSync(registryPath, JSON.stringify({ ...registry, defaultAlias: "preprod" }) + "\n", { mode: 0o600 });
  }
  registerClusterCommand(program, {
    path: registryPath,
    sentropic: {
      cwd: () => "/repo",
      resolveWorkspace: () => LOCAL_WS,
      openBrowser: () => false,
      now: () => Date.now(),
      fetch: globalThis.fetch,
      homeDir: () => defaultHome,
      ...deps,
      out: (s) => out.push(s),
      err: (s) => {
        err.push(s);
        userErr?.(s);
      },
      setExitCode: (c) => {
        code = c;
      },
    },
  });
  try {
    await program.parseAsync(["node", "h2a", "cluster", ...args]);
  } catch (error) {
    thrown = error;
    if (code === 0) code = 1;
  }
  const run = { code, out: out.join(""), err: err.join(""), thrown };
  runs.push(run);
  return run;
}

async function login(f: FakeSentropic, dir: string, extra: string[] = [], deps: Partial<SentropicCliDeps> = {}) {
  const browser = simulatedBrowser();
  const run = await runCli(["login", ...extra], { env: f.env(dir), openBrowser: browser.open, ...deps });
  return { run, browser };
}

function storedToken(f: FakeSentropic, dir: string) {
  return readAuth(serverKey(f.mcpUrl), dir);
}

const refreshGrants = (f: FakeSentropic) => f.tokenRequests.filter((t) => t.get("grant_type") === "refresh_token");

describe("PKCE S256", () => {
  it("derives the RFC 7636 appendix B challenge from its verifier", () => {
    expect(pkceChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("sends a fresh 43-character verifier whose S256 is the challenge, and a fresh state and nonce per login", async () => {
    const f = await fake();
    const dir = freshDir();
    expect((await login(f, dir)).run.code).toBe(0);
    expect((await login(f, dir)).run.code).toBe(0);
    const [a1, a2] = f.authorizeRequests;
    const [t1, t2] = f.tokenRequests;
    for (const [authz, tok] of [[a1!, t1!], [a2!, t2!]] as const) {
      const verifier = tok.get("code_verifier") ?? "";
      expect(verifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
      expect(pkceChallengeS256(verifier)).toBe(authz.get("code_challenge"));
      expect(authz.get("code_challenge_method")).toBe("S256");
    }
    expect(a1!.get("code_challenge")).not.toBe(a2!.get("code_challenge"));
    expect(a1!.get("state")).not.toBe(a2!.get("state"));
    expect(a1!.get("nonce")).not.toBe(a2!.get("nonce"));
    expect((a1!.get("state") ?? "").length).toBeGreaterThanOrEqual(32);
    expect((a1!.get("nonce") ?? "").length).toBeGreaterThanOrEqual(32);
  });
});

describe("h2a cluster login", () => {
  it("refuses built-in prod login before discovery while its public client registration is pending", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const openBrowser = vi.fn(() => false);
    const run = await runCli(["login", "--federation", "prod"], { env: {}, fetch, openBrowser });

    expect(run.code).toBe(1);
    expect(run.err).toMatch(/sentropic prod.*public OAuth client registration is pending/i);
    expect(fetch).not.toHaveBeenCalled();
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("signs in through the 127.0.0.1 loopback redirect and stores the token 0600 with its expiry", async () => {
    const f = await fake();
    const dir = freshDir();
    const before = Date.now();
    const { run, browser } = await login(f, dir);
    expect(run.code, run.err).toBe(0);
    const authz = f.authorizeRequests[0]!;
    const redirect = new URL(authz.get("redirect_uri") ?? "");
    expect(redirect.protocol).toBe("http:");
    expect(redirect.hostname).toBe("127.0.0.1");
    expect(redirect.pathname).toBe("/callback");
    expect(Number(redirect.port)).toBeGreaterThan(0);
    expect(authz.get("response_type")).toBe("code");
    expect(authz.get("client_id")).toBe(CLIENT_ID);
    expect(authz.get("resource")).toBe(f.mcpUrl);
    expect((authz.get("scope") ?? "").split(" ").sort()).toEqual([...PREPROD_SCOPES].sort());
    const tok = f.tokenRequests[0]!;
    expect(tok.get("grant_type")).toBe("authorization_code");
    expect(tok.get("redirect_uri")).toBe(authz.get("redirect_uri"));
    expect(tok.get("client_id")).toBe(CLIENT_ID);
    expect(tok.get("resource")).toBe(f.mcpUrl);

    const stored = storedToken(f, dir);
    expect(stored?.issuer).toBe(f.asUrl);
    expect(stored?.subject).toBe(SUBJECT);
    expect(stored?.refreshToken).toBeUndefined();
    const expiresAt = Date.parse(stored?.expiresAt ?? "");
    expect(expiresAt).toBeGreaterThanOrEqual(before + 3600_000 - 1000);
    expect(statSync(authFilePath(dir)).mode & 0o777).toBe(0o600);

    expect(run.err).toContain(SUBJECT);
    expect(run.err).toContain(TENANT);
    expect(run.err).toContain("/api/v1/auth/oauth/authorize?");
    // single use: once the callback was served, the loopback listener is gone.
    await expect(fetch(browser.callbacks[0]!)).rejects.toThrow();
  });

  it("asks only for discovery and tool invocation on built-in preprod", async () => {
    const f = await fake();
    const { run } = await login(f, freshDir());
    expect(run.code, run.err).toBe(0);
    const scopes = (f.authorizeRequests[0]!.get("scope") ?? "").split(" ");
    expect([...scopes].sort()).toEqual([...PREPROD_SCOPES].sort());
    for (const scope of scopes) expect(CLIENT_ALLOWED_SCOPES).toContain(scope);
  });

  it("signs in on built-in preprod with the account from the access token", async () => {
    const f = await fake();
    const dir = freshDir();
    const { run } = await login(f, dir);
    expect(run.code, run.err).toBe(0);
    expect(f.tokenRequests).toHaveLength(1);
    expect(storedToken(f, dir)?.subject).toBe(SUBJECT);
    expect(run.err).toContain(`account ${SUBJECT}`);
    expect(run.err).toContain(`tenant ${TENANT}`);
  });

  it("refuses an access token minted for another issuer, client or resource server, or without a subject, and stores nothing", async () => {
    for (const accessClaims of [
      { iss: "https://other-as.example" },
      { client_id: "another-client" },
      { aud: "https://other-rs.example/api/v1/mcp" },
      { sub: "" },
    ]) {
      const f = await fake({ accessClaims });
      const dir = freshDir();
      const { run } = await login(f, dir);
      expect(run.code, JSON.stringify(accessClaims)).toBe(1);
      expect(run.err).toMatch(/access token/);
      expect(existsSync(authFilePath(dir))).toBe(false);
    }
  });

  it("prints the authorization URL as the fallback when no browser is opened", async () => {
    const f = await fake();
    const dir = freshDir();
    const browser = simulatedBrowser();
    let opened = false;
    const run = await runCli(["login", "--no-browser"], {
      env: f.env(dir),
      openBrowser: () => {
        throw new Error("the browser must not be launched with --no-browser");
      },
      err: (s) => {
        const url = /(http:\/\/127\.0\.0\.1:\d+\/api\/v1\/auth\/oauth\/authorize\?\S+)/.exec(s)?.[1];
        if (url && !opened) {
          opened = true;
          browser.open(url);
        }
      },
    });
    expect(run.code, run.err).toBe(0);
    expect(opened).toBe(true);
    expect(storedToken(f, dir)?.subject).toBe(SUBJECT);
  });

  it("prints the ephemeral preprod loopback redirect with --no-browser and the default client", async () => {
    const f = await fake();
    const dir = freshDir();
    const browser = simulatedBrowser();
    let printed: URL | undefined;
    const run = await runCli(["login", "--no-browser"], {
      env: f.env(dir, { H2A_SENTROPIC_CLIENT_ID: undefined }),
      openBrowser: () => {
        throw new Error("the browser must not be launched with --no-browser");
      },
      err: (s) => {
        const raw = /(http:\/\/127\.0\.0\.1:\d+\/api\/v1\/auth\/oauth\/authorize\?\S+)/.exec(s)?.[1];
        if (raw && printed === undefined) {
          printed = new URL(raw);
          void browser.open(raw);
        }
      },
    });
    expect(run.code, run.err).toBe(0);
    const redirectUri = printed!.searchParams.get("redirect_uri");
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/callback$/);
    expect(printed!.searchParams.get("client_id")).toBe("h2a-cli");
    expect((printed!.searchParams.get("scope") ?? "").split(" ").sort()).toEqual([...PREPROD_SCOPES].sort());
    expect(f.tokenRequests[0]!.get("redirect_uri")).toBe(redirectUri);
    expect(f.authorizeRequests[0]!.get("client_id")).toBe("h2a-cli");
  });

  it("refuses a callback whose state does not match: nothing exchanged, nothing stored", async () => {
    const f = await fake();
    const dir = freshDir();
    const browser = simulatedBrowser({
      tamper: (cb) => {
        cb.searchParams.set("state", "forged-state");
        return cb;
      },
    });
    const run = await runCli(["login", "--timeout", "1"], { env: f.env(dir), openBrowser: browser.open });
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/state/i);
    expect(f.tokenRequests).toHaveLength(0);
    expect(existsSync(authFilePath(dir))).toBe(false);
  });

  it("lets no forged callback consume the login: a wrong state is refused and the real callback still completes it", async () => {
    const f = await fake();
    const dir = freshDir();
    const statuses: number[] = [];
    const browser = simulatedBrowser({
      before: async (cb) => {
        // A web page guessing the loopback port fires a callback of its own first.
        const forged = new URL(cb);
        forged.searchParams.set("state", "forged-state");
        forged.searchParams.set("code", "attacker-code");
        statuses.push((await fetch(forged)).status);
      },
    });
    const run = await runCli(["login"], { env: f.env(dir), openBrowser: browser.open });
    expect(statuses).toEqual([400]);
    expect(run.code, run.err).toBe(0);
    expect(run.err).toMatch(/state/i);
    expect(f.tokenRequests).toHaveLength(1);
    expect(f.tokenRequests[0]!.get("code")).not.toBe("attacker-code");
    expect(storedToken(f, dir)?.subject).toBe(SUBJECT);
  });

  it("serves only the registered redirect: another path or a forged Host is refused without consuming the login", async () => {
    const f = await fake();
    const dir = freshDir();
    const statuses: number[] = [];
    const browser = simulatedBrowser({
      before: async (cb) => {
        const other = new URL(cb);
        other.pathname = "/elsewhere";
        statuses.push((await fetch(other)).status);
        statuses.push(await new Promise<number>((resolve) => {
          const req = httpRequest(
            { host: "127.0.0.1", port: Number(cb.port), path: `${cb.pathname}${cb.search}`, headers: { host: "attacker.example" } },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", () => resolve(-1));
          req.end();
        }));
      },
    });
    const run = await runCli(["login"], { env: f.env(dir), openBrowser: browser.open });
    expect(statuses).toEqual([404, 404]);
    expect(run.code, run.err).toBe(0);
    expect(f.tokenRequests).toHaveLength(1);
  });

  it("answers a malformed request target with a 404, without crashing or consuming the login", async () => {
    const f = await fake();
    const dir = freshDir();
    const answers: string[] = [];
    const browser = simulatedBrowser({
      before: async (cb) => {
        answers.push(await rawRequest(Number(cb.port), `GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1:${cb.port}\r\nConnection: close\r\n\r\n`));
      },
    });
    const run = await runCli(["login"], { env: f.env(dir), openBrowser: browser.open });
    expect(answers[0]).toMatch(/^HTTP\/1\.1 404 /);
    expect(run.code, run.err).toBe(0);
    expect(f.tokenRequests).toHaveLength(1);
  });

  it("times out with a clear message when the authorization server refuses the redirect URI", async () => {
    const f = await fake({ redirectAllowed: () => false });
    const dir = freshDir();
    const browser = simulatedBrowser();
    const run = await runCli(["login", "--timeout", "1"], { env: f.env(dir), openBrowser: browser.open });
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/no sign-in response/i);
    expect(run.err).toMatch(/redirect/i);
    expect(f.tokenRequests).toHaveLength(0);
    expect(existsSync(authFilePath(dir))).toBe(false);
  });

  it("refuses an authorization response issued by another server (RFC 9207 iss mismatch)", async () => {
    const f = await fake({ iss: "https://evil.example" });
    const dir = freshDir();
    const run = (await login(f, dir)).run;
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/issuer/i);
    expect(f.tokenRequests).toHaveLength(0);
  });

  it("refuses an authorization response without iss when the server advertises it", async () => {
    const f = await fake({ iss: null });
    const dir = freshDir();
    const run = (await login(f, dir)).run;
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/iss/);
    expect(f.tokenRequests).toHaveLength(0);
  });

  it("refuses an id_token whose nonce does not match the one it sent, and stores nothing", async () => {
    const f = await fake({ idTokenAlways: true, nonceOverride: "another-login-nonce" });
    const dir = freshDir();
    const run = (await login(f, dir)).run;
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/nonce/i);
    expect(existsSync(authFilePath(dir))).toBe(false);
  });

  it("checks an id_token the server sends anyway against the nonce of this login, and accepts the matching one", async () => {
    const f = await fake({ idTokenAlways: true });
    const dir = freshDir();
    const { run } = await login(f, dir);
    expect(run.code, run.err).toBe(0);
    expect((f.authorizeRequests[0]!.get("nonce") ?? "").length).toBeGreaterThanOrEqual(32);
    expect(storedToken(f, dir)?.subject).toBe(SUBJECT);
  });

  it("reports an authorization error by its code only, after checking state", async () => {
    const f = await fake({ deny: true });
    const dir = freshDir();
    const run = (await login(f, dir)).run;
    expect(run.code).toBe(1);
    expect(run.err).toContain("access_denied");
    expect(run.err).not.toContain(SENTINEL);
    expect(f.tokenRequests).toHaveLength(0);
  });

  it("warns when the token carries no tenant, and passes an explicit --tenant to the server", async () => {
    const f = await fake({ tid: null });
    const dir = freshDir();
    const first = (await login(f, dir)).run;
    expect(first.code, first.err).toBe(0);
    expect(first.err).toMatch(/no tenant/i);
    expect(first.err).toContain("--tenant");
    await login(f, dir, ["--tenant", "tenant-2"]);
    expect(f.authorizeRequests[1]!.get("tenant")).toBe("tenant-2");
  });

  it("warns when the server grants fewer scopes than publishing needs", async () => {
    const f = await fake({ grantedScope: "mcp:discover" });
    const { run } = await login(f, freshDir());
    expect(run.code, run.err).toBe(0);
    expect(run.err).toMatch(/mcp:tools:invoke was not granted/);
  });

  it("uses the built-in preprod client id when none is configured, and requireClientId still refuses a client-less config", async () => {
    const f = await fake();
    const dir = freshDir();
    const run = await runCli(["login"], {
      env: f.env(dir, { H2A_SENTROPIC_CLIENT_ID: undefined }),
      openBrowser: simulatedBrowser().open,
    });
    expect(run.code, run.err).toBe(0);
    expect(f.discoveryRequests.map((q) => q.get("client_id"))).toContain("h2a-cli");
    expect(f.authorizeRequests[0]!.get("client_id")).toBe("h2a-cli");
    expect(() =>
      requireClientId({ federation: "custom", clientId: undefined } as unknown as SentropicPublishConfig),
    ).toThrow(/no OAuth client is configured/);
  });

  it("refuses an issuer that is neither https nor loopback http", async () => {
    const dir = freshDir();
    const run = await runCli(["login"], {
      env: { H2A_SENTROPIC_ISSUER: "http://auth.example", H2A_SENTROPIC_CLIENT_ID: CLIENT_ID, H2A_SENTROPIC_HOME: dir },
    });
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/https/);
  });

  it("requests offline_access only when discovery for this client advertises the refresh grant", async () => {
    const plain = await fake();
    await login(plain, freshDir());
    expect(plain.authorizeRequests[0]!.get("scope")).not.toContain("offline_access");
    const refreshing = await fake({ refresh: true });
    const dir = freshDir();
    const { run } = await login(refreshing, dir);
    expect(run.code, run.err).toBe(0);
    // The AS advertises refresh per client: the discovery read names ours.
    expect(refreshing.discoveryRequests.map((q) => q.get("client_id"))).toEqual([CLIENT_ID]);
    expect((refreshing.authorizeRequests[0]!.get("scope") ?? "").split(" ").sort()).toEqual([...PREPROD_SCOPES, "offline_access"].sort());
    expect(storedToken(refreshing, dir)?.refreshToken).toContain("rt-");
    const noRefresh = await runCli(["login", "--no-refresh"], {
      env: refreshing.env(freshDir()),
      openBrowser: simulatedBrowser().open,
    });
    expect(noRefresh.code, noRefresh.err).toBe(0);
    expect(refreshing.authorizeRequests[1]!.get("scope")).toBe(PREPROD_SCOPES.join(" "));
  });

  it("fails cleanly on a token endpoint error or an unreadable token response, storing nothing", async () => {
    for (const tokenFailure of ["500", "malformed"] as const) {
      const f = await fake({ tokenFailure });
      const dir = freshDir();
      const run = (await login(f, dir)).run;
      expect(run.code).toBe(1);
      expect(run.err).toMatch(/token endpoint/i);
      expect(existsSync(authFilePath(dir))).toBe(false);
    }
  });
});

describe("h2a cluster status", () => {
  it("shows account, tenant, binding and expiry — never the token", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    expect((await runCli(["bind", BOUND], { env: f.env(dir) })).code).toBe(0);
    const run = await runCli(["status"], { env: f.env(dir) });
    expect(run.code).toBe(0);
    const stored = storedToken(f, dir)!;
    expect(run.out).toContain(SUBJECT);
    expect(run.out).toContain(TENANT);
    expect(run.out).toContain(BOUND);
    expect(run.out).toContain(stored.expiresAt);
    expect(run.out).not.toContain(stored.accessToken);
    const parsed = JSON.parse((await runCli(["status", "--json"], { env: f.env(dir) })).out) as Record<string, unknown>;
    expect(JSON.stringify(parsed)).not.toContain(stored.accessToken);
    expect(parsed).toMatchObject({ loggedIn: true, subject: SUBJECT, tenantId: TENANT, expired: false });
  });

  it("says not logged in when no token is stored", async () => {
    const f = await fake();
    const run = await runCli(["status"], { env: f.env(freshDir()) });
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/not logged in/i);
    expect(run.out).toContain("h2a cluster login");
  });

  it("prompts a re-login once the token has expired", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    const run = await runCli(["status"], { env: f.env(dir), now: () => Date.now() + 2 * HOUR });
    expect(run.out).toMatch(/expired/i);
    expect(run.out).toContain("h2a cluster login");
  });
});

describe("h2a cluster bind / unbind", () => {
  it("records the explicit choice for this local workspace, persisted 0600, shown by status, removed by unbind", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    const bound = await runCli(["bind", BOUND], { env: f.env(dir) });
    expect(bound.code, bound.err).toBe(0);
    const record = readBinding(serverKey(f.mcpUrl), LOCAL_WS, dir);
    expect(record).toMatchObject({ localWorkspace: LOCAL_WS, workspaceId: BOUND, tenantId: TENANT, subject: SUBJECT });
    const path = bindingFilePath(serverKey(f.mcpUrl), LOCAL_WS, dir);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // A routing choice only: none of the listing (role, publishable, name) is kept.
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")) as object).sort()).toEqual(
      ["boundAt", "federation", "localWorkspace", "server", "subject", "tenantId", "workspaceId"],
    );
    const unbound = await runCli(["unbind"], { env: f.env(dir) });
    expect(unbound.code).toBe(0);
    expect(readBinding(serverKey(f.mcpUrl), LOCAL_WS, dir)).toBeUndefined();
    expect((await runCli(["status"], { env: f.env(dir) })).out).toMatch(/not bound/i);
  });

  it("refuses to bind outside a git workspace, or before any login", async () => {
    const f = await fake();
    const dir = freshDir();
    const noLogin = await runCli(["bind", BOUND], { env: f.env(dir) });
    expect(noLogin.code).toBe(1);
    expect(noLogin.err).toContain("h2a cluster login");
    await login(f, dir);
    const noGit = await runCli(["bind", BOUND], { env: f.env(dir), resolveWorkspace: () => undefined });
    expect(noGit.code).toBe(1);
    expect(noGit.err).toMatch(/git/);
  });

  it("checks the workspace against workspaces_list: one the account cannot read or cannot publish to is refused, nothing recorded", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    const unknown = await runCli(["bind", "ws-unknown"], { env: f.env(dir) });
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("ws-unknown");
    expect(unknown.err).toContain("h2a cluster workspaces");
    const viewer = await runCli(["bind", "ws-viewer"], { env: f.env(dir) });
    expect(viewer.code).toBe(1);
    expect(viewer.err).toMatch(/not publishable/);
    expect(viewer.err).toContain("viewer");
    expect(readBinding(serverKey(f.mcpUrl), LOCAL_WS, dir)).toBeUndefined();
    const accepted = await runCli(["bind", BOUND], { env: f.env(dir) });
    expect(accepted.code, accepted.err).toBe(0);
    expect(accepted.err).toContain("Sentropic one");
    expect(readBinding(serverKey(f.mcpUrl), LOCAL_WS, dir)?.workspaceId).toBe(BOUND);
    // The workspace in question travels as params.workspaceRef: train 1b refuses a non-member one
    // at tools/list already (403 access_denied); the others get the closed, argument-free call.
    const lists = f.rsRequests.filter((r) => r.body.method === "tools/list");
    expect(lists.map((r) => (r.body.params as { workspaceRef?: string }).workspaceRef)).toEqual(["ws-unknown", "ws-viewer", BOUND]);
    expect(f.toolCalls).toEqual([
      { name: "workspaces_list", arguments: {}, workspaceRef: "ws-viewer" },
      { name: "workspaces_list", arguments: {}, workspaceRef: BOUND },
    ]);
  });

  it("detects workspaces_list by its presence in tools/list: absent, the bind is recorded unchecked with a warning and the tool is never called", async () => {
    const f = await fake({ workspacesTool: false });
    const dir = freshDir();
    await login(f, dir);
    const run = await runCli(["bind", BOUND], { env: f.env(dir) });
    expect(run.code, run.err).toBe(0);
    expect(run.err).toMatch(/does not offer workspaces_list/);
    expect(run.err).toMatch(/without validation/);
    expect(readBinding(serverKey(f.mcpUrl), LOCAL_WS, dir)?.workspaceId).toBe(BOUND);
    expect(f.rsRequests.some((r) => r.body.method === "tools/list")).toBe(true);
    expect(f.toolCalls).toHaveLength(0);
  });

  it("before workspaces_list, reads a -32603 on tools/list as the tool absent: the bind is recorded unchecked, with both warnings", async () => {
    const f = await fake({ workspacesTool: false });
    const dir = freshDir();
    await login(f, dir);
    const run = await runCli(["bind", "ws-other-tenant"], { env: f.env(dir) });
    expect(run.code, run.err).toBe(0);
    expect(run.err).toMatch(/without validation/);
    expect(run.err).toContain("-32603");
    expect(readBinding(serverKey(f.mcpUrl), LOCAL_WS, dir)?.workspaceId).toBe("ws-other-tenant");
    expect(f.toolCalls).toHaveLength(0);
    // The listing was asked for that very workspace: params.workspaceRef is always sent.
    const lists = f.rsRequests.filter((r) => r.body.method === "tools/list");
    expect(lists.map((r) => (r.body.params as { workspaceRef?: string }).workspaceRef)).toEqual(["ws-other-tenant"]);
  });

  it("reads the list afresh at every bind and never stores it", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    expect((await runCli(["bind", BOUND], { env: f.env(dir) })).code).toBe(0);
    // The account loses its publish rights after the bind: the next bind sees it at once.
    f.opts.directory = [{ workspaceRef: BOUND, name: "Sentropic one", role: "viewer", publishable: false }];
    const again = await runCli(["bind", BOUND], { env: f.env(dir) });
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/not publishable/);
    expect(f.toolCalls.filter((c) => c.name === "workspaces_list")).toHaveLength(2);
    expect(readdirSync(dir).sort()).toEqual(["h2a-auth.json", "h2a-bindings"]);
    expect(readdirSync(bindingsDir(dir))).toHaveLength(1);
    const stored = readFileSync(bindingFilePath(serverKey(f.mcpUrl), LOCAL_WS, dir), "utf8");
    for (const listed of ["publishable", "role", "Sentropic one", "ws-viewer", "workspaces"]) expect(stored).not.toContain(listed);
  });
});

describe("h2a cluster workspaces", () => {
  it("lists the id, role, publishable flag and name of each workspace from workspaces_list, never the token", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    const run = await runCli(["workspaces"], { env: f.env(dir), resolveWorkspace: () => undefined });
    expect(run.code, run.err).toBe(0);
    expect(run.out).toMatch(/ws-viewer\s+viewer\s+no\s+Read only/);
    expect(run.out).toMatch(/ws-sentropic-1\s+editor\s+yes\s+Sentropic one/);
    expect(run.out.indexOf("ws-viewer")).toBeLessThan(run.out.indexOf(BOUND)); // the server's order
    const stored = storedToken(f, dir)!;
    expect(run.out + run.err).not.toContain(stored.accessToken);
    expect(f.toolCalls).toEqual([{ name: "workspaces_list", arguments: {} }]);
    const parsed = JSON.parse((await runCli(["workspaces", "--json"], { env: f.env(dir) })).out) as { workspaces: unknown[] };
    expect(parsed.workspaces).toEqual([
      { workspaceRef: "ws-viewer", name: "Read only", role: "viewer", publishable: false, boundHere: false },
      { workspaceRef: BOUND, name: "Sentropic one", role: "editor", publishable: true, boundHere: false },
    ]);
    expect(JSON.stringify(parsed)).not.toContain(stored.accessToken);
  });

  it("marks the workspace bound here and carries its workspaceRef on the call", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    expect((await runCli(["bind", BOUND], { env: f.env(dir) })).code).toBe(0);
    const run = await runCli(["workspaces"], { env: f.env(dir) });
    expect(run.code, run.err).toBe(0);
    expect(run.out).toMatch(/^\* ws-sentropic-1\s/m);
    expect(run.out).toMatch(/^ {2}ws-viewer\s/m);
    expect(f.toolCalls.at(-1)).toEqual({ name: "workspaces_list", arguments: {}, workspaceRef: BOUND });
  });

  it("says when the resource server does not offer workspaces_list yet, and calls nothing", async () => {
    const f = await fake({ workspacesTool: false });
    const dir = freshDir();
    await login(f, dir);
    const run = await runCli(["workspaces"], { env: f.env(dir) });
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/does not offer workspaces_list/);
    expect(run.err).toContain("h2a cluster bind");
    expect(f.toolCalls).toHaveLength(0);
  });

  it("before workspaces_list, reads a -32603 on tools/list as the tool not offered, and calls nothing", async () => {
    // The server's default workspace cannot be bound (none, or the most recent one in another tenant).
    const f = await fake({ workspacesTool: false, defaultWorkspace: "ws-in-another-tenant" });
    const dir = freshDir();
    await login(f, dir);
    const run = await runCli(["workspaces"], { env: f.env(dir), resolveWorkspace: () => undefined });
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/does not offer workspaces_list/);
    expect(run.err).toContain("h2a cluster bind");
    expect(f.toolCalls).toHaveLength(0);
  });

  it("prompts a re-login when the resource server refuses the credential", async () => {
    const f = await fake({ directoryDenied: true });
    const dir = freshDir();
    await login(f, dir);
    const run = await runCli(["workspaces"], { env: f.env(dir) });
    expect(run.code).toBe(1);
    expect(run.err).toContain("access_denied");
    expect(run.err).toContain("h2a cluster login");
  });

  it("after the account is removed from the bound workspace, lists the others without the stale workspaceRef and says the binding is stale", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    expect((await runCli(["bind", BOUND], { env: f.env(dir) })).code).toBe(0);
    // The membership row is deleted: train 1b refuses BOUND at authentication, and workspaces_list no longer lists it.
    f.opts.members = ["ws-viewer"];
    f.opts.directory = DIRECTORY.filter((entry) => entry.workspaceRef !== BOUND);
    const tools = await runCli(["tools", "--preprod"], { env: f.env(dir) });
    expect(tools.code).toBe(1);
    expect(tools.err).toContain(`refused workspace ${BOUND} (access_denied)`);
    expect(tools.err).toContain("h2a cluster workspaces");
    expect(tools.err).toContain("h2a cluster unbind");
    const before = f.rsRequests.length;
    const listed = await runCli(["workspaces"], { env: f.env(dir) });
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out).toMatch(/ws-viewer\s+viewer\s+no\s+Read only/);
    expect(listed.out).not.toContain(BOUND);
    expect(listed.err).toContain(
      `the workspace bound here (${BOUND}) is no longer accessible to this account: bind another one, or \`h2a cluster unbind\``,
    );
    expect(listed.err).not.toContain("* = bound here");
    // One refusal of the stale workspaceRef, then the listing read without it.
    const calls = f.rsRequests
      .slice(before)
      .filter((r) => r.body.method === "tools/list" || r.body.method === "tools/call")
      .map((r) => [r.body.method, (r.body.params as { workspaceRef?: string }).workspaceRef]);
    expect(calls).toEqual([["tools/list", BOUND], ["tools/list", undefined], ["tools/call", undefined]]);
    const parsed = JSON.parse((await runCli(["workspaces", "--json"], { env: f.env(dir) })).out) as Record<string, unknown>;
    expect(parsed).toMatchObject({ boundWorkspaceRef: BOUND, staleBinding: true });
    // `unbind`, the way out the warning names, ends it.
    expect((await runCli(["unbind"], { env: f.env(dir) })).code).toBe(0);
    const after = await runCli(["workspaces"], { env: f.env(dir) });
    expect(after.code, after.err).toBe(0);
    expect(after.err).not.toContain("no longer accessible");
    expect(JSON.parse((await runCli(["workspaces", "--json"], { env: f.env(dir) })).out)).toMatchObject({ staleBinding: false });
  });

  it("tells an account the resource server finds no workspace for to join one or bind, not to log in again", async () => {
    // Train 1b: tools/list without a workspaceRef binds the account's default member workspace; with none it is refused.
    const f = await fake({ directory: [] });
    const dir = freshDir();
    await login(f, dir);
    for (const args of [["workspaces"], ["tools", "--preprod"]]) {
      const run = await runCli(args, { env: f.env(dir), resolveWorkspace: () => undefined });
      expect(run.code, args.join(" ")).toBe(1);
      expect(run.err).toContain("the resource server finds no workspace for this account (access_denied without a workspaceRef)");
      expect(run.err).toContain("join one, or `h2a cluster bind <workspace-id>`");
      expect(run.err).not.toContain("h2a cluster login");
    }
    const lists = f.rsRequests.filter((r) => r.body.method === "tools/list");
    expect(lists).toHaveLength(2);
    for (const list of lists) expect((list.body.params as { workspaceRef?: string }).workspaceRef).toBeUndefined();
    expect(f.toolCalls).toHaveLength(0);
  });

  it("prints a server-chosen name without control or bidirectional formatting characters", async () => {
    const f = await fake({
      directory: [{ workspaceRef: "ws-x", name: "Evil\u001b[2J‮name\u0007⁦", role: "editor", publishable: true }],
    });
    const dir = freshDir();
    await login(f, dir);
    for (const args of [["workspaces"], ["workspaces", "--json"]]) {
      const run = await runCli(args, { env: f.env(dir) });
      expect(run.code, run.err).toBe(0);
      expect(run.out).toContain("Evil");
      for (const line of run.out.split("\n")) expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      expect(run.out).not.toContain("\\u001b");
    }
  });
});

describe("h2a cluster tools --preprod (MCP tools/list)", () => {
  it("refuses without the explicit --preprod flag and calls nothing", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    const run = await runCli(["tools"], { env: f.env(dir) });
    expect(run.code).toBe(1);
    expect(run.err).toContain("--preprod");
    expect(f.rsRequests).toHaveLength(0);
  });

  it("lists the tools of the bound workspace with the stored bearer token", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    await runCli(["bind", BOUND], { env: f.env(dir) });
    const run = await runCli(["tools", "--preprod"], { env: f.env(dir) });
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("artifacts_list");
    expect(run.out).toContain("artifacts_publish");
    const list = f.rsRequests.filter((r) => r.body.method === "tools/list").at(-1)!;
    expect(list.authorization).toBe(`Bearer ${storedToken(f, dir)!.accessToken}`);
    expect((list.body.params as { workspaceRef?: string }).workspaceRef).toBe(BOUND);
  });

  it("refuses a resource server other than sentropic preprod or a loopback test server, before any network call", async () => {
    const dir = freshDir();
    const mcpUrl = "https://rs.example.test/api/v1/mcp";
    writeAuth({
      server: serverKey(mcpUrl),
      issuer: "https://preprod.auth.sent-tech.ca",
      accessToken: `at-${SENTINEL}`,
      expiresAt: new Date(Date.now() + HOUR).toISOString(),
      subject: SUBJECT,
    }, dir);
    const calls: string[] = [];
    const run = await runCli(["tools", "--preprod"], {
      env: { H2A_SENTROPIC_MCP_URL: mcpUrl, H2A_SENTROPIC_CLIENT_ID: CLIENT_ID, H2A_SENTROPIC_HOME: dir },
      resolveWorkspace: () => undefined,
      fetch: async (input) => {
        calls.push(String(input));
        throw new TypeError("network disabled in this test");
      },
    });
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/limited to/);
    expect(calls).toEqual([]);
  });

  it("refuses a binding made by another account or in another tenant, and asks to bind again", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    expect((await runCli(["bind", BOUND], { env: f.env(dir) })).code).toBe(0);
    for (const change of [{ tid: "tenant-other" }, { sub: "user-other" }]) {
      Object.assign(f.opts, { tid: TENANT, sub: SUBJECT }, change);
      expect((await login(f, dir)).run.code).toBe(0);
      const before = f.rsRequests.length;
      const run = await runCli(["tools", "--preprod"], { env: f.env(dir) });
      expect(run.code, JSON.stringify(change)).toBe(1);
      expect(run.err).toMatch(/another account or in another tenant/);
      expect(run.err).toContain("h2a cluster bind");
      expect(f.rsRequests.length).toBe(before);
    }
  });

  it("invites to re-run the workspaces command when the account no longer has the bound workspace", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    expect((await runCli(["bind", BOUND], { env: f.env(dir) })).code).toBe(0);
    // Revoked after the bind: the server lists no publish tool for it any more.
    f.opts.directory = DIRECTORY.filter((entry) => entry.workspaceRef !== BOUND);
    const run = await runCli(["tools", "--preprod"], { env: f.env(dir) });
    expect(run.code).toBe(1);
    expect(run.err).toContain(BOUND);
    expect(run.err).toContain("h2a cluster workspaces");
  });

  it("before workspaces_list, a -32603 for want of a default workspace is unblocked by binding: tools/list then carries the bound workspaceRef", async () => {
    const f = await fake({ workspacesTool: false, defaultWorkspace: "ws-in-another-tenant" });
    const dir = freshDir();
    await login(f, dir);
    const unbound = await runCli(["tools", "--preprod"], { env: f.env(dir), resolveWorkspace: () => undefined });
    expect(unbound.code).toBe(1);
    expect(unbound.err).toContain("-32603");
    expect(unbound.err).toContain("h2a cluster bind");
    expect((await runCli(["bind", BOUND], { env: f.env(dir) })).code).toBe(0);
    const bound = await runCli(["tools", "--preprod"], { env: f.env(dir) });
    expect(bound.code, bound.err).toBe(0);
    expect(bound.out).toContain("artifacts_publish");
    const lists = f.rsRequests.filter((r) => r.body.method === "tools/list");
    expect((lists.at(-1)!.body.params as { workspaceRef?: string }).workspaceRef).toBe(BOUND);
    expect(f.toolCalls).toHaveLength(0);
  });

  it("prompts a re-login for an expired token and never reaches the resource server", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    const run = await runCli(["tools", "--preprod"], { env: f.env(dir), now: () => Date.now() + 2 * HOUR });
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/expired/i);
    expect(run.err).toContain("h2a cluster login");
    expect(run.thrown).toBeUndefined();
    expect(f.rsRequests).toHaveLength(0);
  });

  it("prompts a re-login when the resource server rejects the token", async () => {
    const f = await fake();
    const dir = freshDir();
    await login(f, dir);
    for (const at of f.accessTokens.values()) at.active = false;
    const run = await runCli(["tools", "--preprod"], { env: f.env(dir) });
    expect(run.code).toBe(1);
    expect(run.err).toContain("invalid_token");
    expect(run.err).toContain("h2a cluster login");
  });
});

describe("MCP tools/call on the publish path", () => {
  async function session(opts: FakeOptions = {}) {
    const f = await fake(opts);
    const dir = freshDir();
    expect((await login(f, dir)).run.code).toBe(0);
    const token = storedToken(f, dir)!;
    return { f, mcp: await openMcpSession({ fetch: globalThis.fetch, mcpUrl: f.mcpUrl, token, clientVersion: "test" }) };
  }

  it("carries params.workspaceRef of the bound workspace next to name and arguments", async () => {
    const { f, mcp } = await session();
    const result = await mcp.callTool({ name: "artifacts_publish", arguments: { title: "t" }, workspaceRef: BOUND });
    expect(result.isError).toBe(false);
    expect(result.payload).toEqual({ ok: true, workspaceRef: BOUND });
    expect(f.toolCalls).toEqual([{ name: "artifacts_publish", arguments: { title: "t" }, workspaceRef: BOUND }]);
  });

  it("never sends a workspace-bound tools/call without a workspaceRef", async () => {
    const { f, mcp } = await session();
    await expect(mcp.callTool({ name: "artifacts_publish", arguments: {}, workspaceRef: undefined })).rejects.toThrow(/bind/);
    expect(f.toolCalls).toHaveLength(0);
  });

  it("turns a revocation between bind and publish into a clean access_denied that invites to re-run the workspaces command", async () => {
    const { f, mcp } = await session();
    for (const revoke of [
      () => {
        f.opts.directory = [{ workspaceRef: BOUND, name: "Sentropic one", role: "viewer", publishable: false }];
      },
      () => {
        f.opts.callDenied = true;
      },
    ]) {
      revoke();
      let error: unknown;
      try {
        await mcp.callTool({ name: "artifacts_publish", arguments: {}, workspaceRef: BOUND });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(SentropicWorkspaceAccessError);
      const message = publicErrorMessage(error);
      expect(message).toContain("access_denied");
      expect(message).toContain(BOUND);
      expect(message).toContain("h2a cluster workspaces");
      expect(inspect(error, { depth: 8 })).not.toContain(SENTINEL);
    }
  });
});

describe("refresh-token rotation (when the server issues refresh tokens)", () => {
  it("rotates on every refresh: the stored pair is replaced and the old refresh token is never kept", async () => {
    const f = await fake({ refresh: true });
    const dir = freshDir();
    await login(f, dir);
    const first = storedToken(f, dir)!;
    const later = Date.now() + 2 * HOUR;
    const run = await runCli(["tools", "--preprod"], { env: f.env(dir), now: () => later });
    expect(run.code, run.err).toBe(0);
    const refresh = refreshGrants(f)[0]!;
    expect(refresh.get("refresh_token")).toBe(first.refreshToken);
    expect(refresh.get("client_id")).toBe(CLIENT_ID);
    // RFC 8707 on the refresh too: the one resource the grant was sealed with (the AS compares it as is).
    expect(refresh.getAll("resource")).toEqual([f.mcpUrl]);
    const second = storedToken(f, dir)!;
    expect(second.refreshToken).toBeDefined();
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(second.accessToken).not.toBe(first.accessToken);
    expect(readFileSync(authFilePath(dir), "utf8")).not.toContain(first.refreshToken!);
    expect(Date.parse(second.expiresAt!)).toBeGreaterThan(later);
    // The next refresh presents the rotated token, never the old one.
    const again = await runCli(["tools", "--preprod"], { env: f.env(dir), now: () => later + 2 * HOUR });
    expect(again.code, again.err).toBe(0);
    expect(refreshGrants(f)[1]!.get("refresh_token")).toBe(second.refreshToken);
    expect(refreshGrants(f)[1]!.getAll("resource")).toEqual([f.mcpUrl]);
  });

  it("keeps the pair another process rotated while this refresh was in flight (compare-and-set)", async () => {
    const f = await fake({ refresh: true });
    const dir = freshDir();
    await login(f, dir);
    const first = storedToken(f, dir)!;
    const later = Date.now() + 2 * HOUR;
    const theirs = f.mintPair(f.refreshTokens.get(first.refreshToken!)!.scope);
    // Another h2a process finishes its own rotation between our refresh answer and our store write.
    const racingFetch: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (String(init?.body ?? "").includes("grant_type=refresh_token")) {
        writeAuth({ ...first, accessToken: theirs.accessToken, refreshToken: theirs.refreshToken, expiresAt: new Date(later + HOUR).toISOString() }, dir);
      }
      return res;
    };
    const run = await runCli(["tools", "--preprod"], { env: f.env(dir), now: () => later, fetch: racingFetch });
    expect(run.code, run.err).toBe(0);
    const stored = storedToken(f, dir)!;
    expect(stored.refreshToken).toBe(theirs.refreshToken);
    expect(stored.accessToken).toBe(theirs.accessToken);
    const list = f.rsRequests.find((r) => r.body.method === "tools/list")!;
    expect(list.authorization).toBe(`Bearer ${theirs.accessToken}`);
  });

  it("serializes concurrent refreshes: one refresh grant, and the rotated pair survives reuse detection", async () => {
    const f = await fake({ refresh: true });
    const dir = freshDir();
    await login(f, dir);
    const later = Date.now() + 2 * HOUR;
    const [a, b] = await Promise.all([
      runCli(["tools", "--preprod"], { env: f.env(dir), now: () => later }),
      runCli(["tools", "--preprod"], { env: f.env(dir), now: () => later }),
    ]);
    expect(a.code, a.err).toBe(0);
    expect(b.code, b.err).toBe(0);
    expect(refreshGrants(f)).toHaveLength(1);
    const stored = storedToken(f, dir)!;
    expect(f.refreshTokens.get(stored.refreshToken!)?.active).toBe(true);
    expect(existsSync(`${authFilePath(dir)}.refresh.lock`)).toBe(false);
  });

  it("waits for a refresh lock another process holds, then refuses without presenting the refresh token", async () => {
    const f = await fake({ refresh: true });
    const dir = freshDir();
    await login(f, dir);
    const lock = `${authFilePath(dir)}.refresh.lock`;
    writeFileSync(lock, "4242:another-process", { mode: 0o600 });
    const run = await runCli(["tools", "--preprod"], {
      env: f.env(dir),
      now: () => Date.now() + 2 * HOUR,
      refreshLockWaitMs: 300,
    } as Partial<SentropicCliDeps>);
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/another h2a process is refreshing/);
    expect(refreshGrants(f)).toHaveLength(0);
    expect(readFileSync(lock, "utf8")).toBe("4242:another-process");
    expect(f.rsRequests).toHaveLength(0);
  });

  it("uses the pair the lock holder rotated meanwhile, and breaks a stale lock left by a dead process", async () => {
    const f = await fake({ refresh: true });
    const dir = freshDir();
    await login(f, dir);
    const first = storedToken(f, dir)!;
    const lock = `${authFilePath(dir)}.refresh.lock`;
    const later = Date.now() + 2 * HOUR;
    writeFileSync(lock, "4242:another-process", { mode: 0o600 });
    const theirs = f.mintPair(f.refreshTokens.get(first.refreshToken!)!.scope);
    setTimeout(() => {
      // The live holder finishes its own rotation, then releases its lock.
      writeAuth({ ...first, accessToken: theirs.accessToken, refreshToken: theirs.refreshToken, expiresAt: new Date(later + HOUR).toISOString() }, dir);
      rmSync(lock, { force: true });
    }, 150);
    const waited = await runCli(["tools", "--preprod"], {
      env: f.env(dir),
      now: () => later,
      refreshLockWaitMs: 5000,
    } as Partial<SentropicCliDeps>);
    expect(waited.code, waited.err).toBe(0);
    expect(refreshGrants(f)).toHaveLength(0);
    expect(f.rsRequests.find((r) => r.body.method === "tools/list")?.authorization).toBe(`Bearer ${theirs.accessToken}`);
    // A dead holder: its lock is older than any refresh lasts, so it is broken and the refresh runs.
    writeFileSync(lock, "4243:dead-process", { mode: 0o600 });
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, old, old);
    const broke = await runCli(["tools", "--preprod"], {
      env: f.env(dir),
      now: () => later + 2 * HOUR,
      refreshLockWaitMs: 5000,
    } as Partial<SentropicCliDeps>);
    expect(broke.code, broke.err).toBe(0);
    expect(refreshGrants(f)).toHaveLength(1);
    expect(refreshGrants(f)[0]!.get("refresh_token")).toBe(theirs.refreshToken);
    expect(existsSync(lock)).toBe(false);
  });

  it("a refused refresh prompts a re-login, drops the dead token, and does not crash", async () => {
    const f = await fake({ refresh: true });
    const dir = freshDir();
    await login(f, dir);
    f.opts.refuseRefresh = true;
    const run = await runCli(["tools", "--preprod"], { env: f.env(dir), now: () => Date.now() + 2 * HOUR });
    expect(run.code).toBe(1);
    expect(run.thrown).toBeUndefined();
    expect(run.err).toContain("invalid_grant");
    expect(run.err).toContain("h2a cluster login");
    expect(storedToken(f, dir)).toBeUndefined();
    expect(f.rsRequests).toHaveLength(0);
  });
});

describe("h2a cluster logout", () => {
  it("revokes on the server, then removes the token locally", async () => {
    const f = await fake({ refresh: true });
    const dir = freshDir();
    await login(f, dir);
    const stored = storedToken(f, dir)!;
    const run = await runCli(["logout"], { env: f.env(dir) });
    expect(run.code, run.err).toBe(0);
    const revoked = f.revokeRequests.map((r) => r.get("token"));
    expect(revoked).toContain(stored.accessToken);
    expect(revoked).toContain(stored.refreshToken);
    expect(storedToken(f, dir)).toBeUndefined();
    expect((await runCli(["status"], { env: f.env(dir) })).out).toMatch(/not logged in/i);
  });

  it("still removes the token locally when the server revocation fails, and --local-only calls nothing", async () => {
    const f = await fake({ revokeFailure: true });
    const dir = freshDir();
    await login(f, dir);
    const run = await runCli(["logout"], { env: f.env(dir) });
    expect(run.code).toBe(0);
    expect(run.err).toMatch(/revocation/i);
    expect(storedToken(f, dir)).toBeUndefined();
    const g = await fake();
    const dir2 = freshDir();
    await login(g, dir2);
    expect((await runCli(["logout", "--local-only"], { env: g.env(dir2) })).code).toBe(0);
    expect(g.revokeRequests).toHaveLength(0);
    expect(storedToken(g, dir2)).toBeUndefined();
  });
});

describe("no secret ever reaches the output or an error (sentinel)", () => {
  it("prints no lower-level error text: a parse error quoting bytes, or a store error carrying them as cause", () => {
    let parseError: unknown;
    try {
      JSON.parse(SENTINEL);
    } catch (error) {
      parseError = error;
    }
    expect(String(parseError)).toContain(SENTINEL); // V8 quotes the bytes it failed on…
    expect(publicErrorMessage(parseError)).not.toContain(SENTINEL); // …and the CLI line never does.
    // Even a store error that carried such an error as its cause prints its own message only.
    const damaged = new DamagedAuthFileError("/state/h2a-auth.json", "unreadable", { cause: parseError as NodeJS.ErrnoException });
    expect(publicErrorMessage(damaged)).not.toContain(SENTINEL);
    expect(publicErrorMessage(new Error(SENTINEL))).not.toContain(SENTINEL);
  });


  it("never prints the code, the code verifier, an access, refresh or id token, nor a server body", async () => {
    runs.length = 0;
    const verifiers: string[] = [];
    const scenarios: Array<{ opts: FakeOptions; steps: (f: FakeSentropic, dir: string) => Promise<void> }> = [
      { opts: { refresh: true }, steps: async (f, dir) => {
        await runCli(["status", "--json"], { env: f.env(dir) });
        await runCli(["workspaces"], { env: f.env(dir) });
        await runCli(["bind", BOUND], { env: f.env(dir) });
        await runCli(["workspaces", "--json"], { env: f.env(dir) });
        await runCli(["tools", "--preprod"], { env: f.env(dir), now: () => Date.now() + 2 * HOUR });
        await runCli(["logout"], { env: f.env(dir) });
      } },
      { opts: { refresh: true }, steps: async (f, dir) => {
        f.opts.refuseRefresh = true;
        await runCli(["tools", "--preprod"], { env: f.env(dir), now: () => Date.now() + 2 * HOUR });
      } },
      { opts: {}, steps: async (f, dir) => {
        await runCli(["bind", "ws-unknown"], { env: f.env(dir) });
        await runCli(["bind", "ws-viewer"], { env: f.env(dir) });
        await runCli(["bind", BOUND], { env: f.env(dir) });
        f.opts.directory = DIRECTORY.filter((entry) => entry.workspaceRef !== BOUND);
        await runCli(["tools", "--preprod"], { env: f.env(dir) });
        await runCli(["workspaces"], { env: f.env(dir) });
        await runCli(["workspaces", "--json"], { env: f.env(dir) });
        f.opts.directoryDenied = true;
        await runCli(["workspaces"], { env: f.env(dir) });
        await runCli(["bind", BOUND], { env: f.env(dir) });
      } },
      { opts: { directory: [] }, steps: async (f, dir) => {
        await runCli(["workspaces"], { env: f.env(dir), resolveWorkspace: () => undefined });
        await runCli(["tools", "--preprod"], { env: f.env(dir), resolveWorkspace: () => undefined });
      } },
      { opts: { workspacesTool: false }, steps: async (f, dir) => {
        await runCli(["workspaces"], { env: f.env(dir) });
        await runCli(["bind", "ws-anything"], { env: f.env(dir) });
      } },
      { opts: { workspacesTool: false, defaultWorkspace: "ws-in-another-tenant" }, steps: async (f, dir) => {
        await runCli(["tools", "--preprod"], { env: f.env(dir), resolveWorkspace: () => undefined });
        await runCli(["workspaces"], { env: f.env(dir), resolveWorkspace: () => undefined });
        await runCli(["bind", BOUND], { env: f.env(dir) });
        await runCli(["tools", "--preprod"], { env: f.env(dir) });
      } },
      { opts: {}, steps: async (f, dir) => {
        f.opts.rsFailure = "500";
        await runCli(["tools", "--preprod"], { env: f.env(dir) });
        await runCli(["workspaces"], { env: f.env(dir) });
        delete f.opts.rsFailure;
        for (const at of f.accessTokens.values()) at.active = false;
        await runCli(["tools", "--preprod"], { env: f.env(dir) });
        await runCli(["bind", BOUND], { env: f.env(dir) });
        f.opts.revokeFailure = true;
        await runCli(["logout"], { env: f.env(dir) });
      } },
      { opts: { tokenFailure: "500" }, steps: async () => {} },
      { opts: { tokenFailure: "malformed" }, steps: async () => {} },
      { opts: { deny: true }, steps: async () => {} },
      { opts: { idTokenAlways: true, nonceOverride: "x" }, steps: async () => {} },
      { opts: { accessClaims: { aud: "https://other-rs.example/api/v1/mcp" } }, steps: async () => {} },
    ];
    // Unexpected failures inside the CLI: their own messages (which may quote anything) never print.
    const unexpected = await fake();
    const unexpectedDir = freshDir();
    await login(unexpected, unexpectedDir);
    await runCli(["status"], {
      env: unexpected.env(unexpectedDir),
      resolveWorkspace: () => {
        throw new Error(`git exploded on ${SENTINEL}`);
      },
    });
    await runCli(["tools", "--preprod"], {
      env: unexpected.env(unexpectedDir),
      fetch: async () => {
        throw new TypeError(`fetch failed for http://127.0.0.1/callback?code=${SENTINEL}`);
      },
    });
    expect(runs.slice(-2).every((run) => run.code === 1)).toBe(true);
    for (const scenario of scenarios) {
      const f = await fake(scenario.opts);
      const dir = freshDir();
      await login(f, dir);
      await scenario.steps(f, dir);
      verifiers.push(...f.tokenRequests.map((t) => t.get("code_verifier")).filter((v): v is string => !!v));
    }
    expect(runs.length).toBeGreaterThan(20);
    expect(verifiers.length).toBeGreaterThan(5);
    for (const run of runs) {
      const rendered = [run.out, run.err, run.thrown === undefined ? "" : inspect(run.thrown, { depth: 8 })].join("\n");
      expect(rendered).not.toContain(SENTINEL);
      for (const verifier of verifiers) expect(rendered).not.toContain(verifier);
    }
  });
});

describe("configurable OAuth/MCP federations", () => {
  it("parses declarative federations and defaultFederation from user config alongside the built-ins", () => {
    const empty = parseSentropicUserConfig(undefined);
    expect(empty.defaultFederation).toBe("preprod");
    expect(empty.federations).toEqual([
      {
        name: "preprod",
        issuer: SENTROPIC_ENVIRONMENTS.preprod.issuer,
        mcpUrl: SENTROPIC_ENVIRONMENTS.preprod.mcpUrl,
        server: serverKey(SENTROPIC_ENVIRONMENTS.preprod.mcpUrl),
        clientId: "h2a-cli",
        redirectPort: 0,
        scopes: [...PREPROD_SCOPES],
        label: undefined,
        builtIn: true,
      },
      {
        name: "prod",
        issuer: "https://auth.sent-tech.ca",
        mcpUrl: "https://pages.sent-tech.ca/api/v1/mcp/apps/pages",
        server: "https://pages.sent-tech.ca",
        clientId: "h2a-cli",
        redirectPort: 0,
        scopes: ["openid", "pages:artifacts:read", "pages:artifacts:write"],
        label: undefined,
        builtIn: true,
      },
    ]);

    const parsed = parseSentropicUserConfig({
      sentropic: {
        defaultFederation: "mesh-alpha",
        federations: [
          {
            name: "mesh-alpha",
            issuer: "https://auth.alpha.example.test/",
            mcpUrl: "https://mcp.alpha.example.test/api/v1/mcp/",
            clientId: "h2a-cli-alpha",
            redirectPort: 18400,
            label: "Alpha Mesh",
          },
          {
            name: "mesh-beta",
            issuer: "http://127.0.0.1:19400",
            mcpUrl: "http://127.0.0.1:19401/api/v1/mcp",
            clientId: "h2a-cli-beta",
          },
        ],
      },
    });
    expect(parsed.defaultFederation).toBe("mesh-alpha");
    expect(parsed.federations.map((f) => f.name)).toEqual(["preprod", "prod", "mesh-alpha", "mesh-beta"]);
    const alpha = parsed.federations.find((f) => f.name === "mesh-alpha")!;
    expect(alpha).toEqual({
      name: "mesh-alpha",
      issuer: "https://auth.alpha.example.test",
      mcpUrl: "https://mcp.alpha.example.test/api/v1/mcp",
      server: "https://mcp.alpha.example.test",
      clientId: "h2a-cli-alpha",
      redirectPort: 18400,
      label: "Alpha Mesh",
      builtIn: false,
    });
  });

  it("validates every federation entry (assertSafeEndpoint, clientId, redirectPort, label, duplicates, defaultFederation) and never quotes malformed config bytes", () => {
    const base = {
      name: "mesh-a",
      issuer: "https://auth.alpha.example.test",
      mcpUrl: "https://mcp.alpha.example.test/api/v1/mcp",
      clientId: "h2a-cli",
    };
    const badEntries: unknown[] = [
      { ...base, name: "" },
      { ...base, name: "bad name" },
      { ...base, name: "../escape" },
      { ...base, issuer: "http://auth.alpha.example.test" },
      { ...base, issuer: "https://user:pass@auth.alpha.example.test" },
      { ...base, issuer: "https://auth.alpha.example.test?x=1" },
      { ...base, issuer: "https://auth.alpha.example.test#frag" },
      { ...base, mcpUrl: "http://mcp.alpha.example.test/api/v1/mcp" },
      { ...base, mcpUrl: "https://mcp.alpha.example.test/api/v1/mcp?x=1" },
      { ...base, mcpUrl: "https://mcp.alpha.example.test/api/v1/mcp#frag" },
      { ...base, clientId: "" },
      { ...base, clientId: "bad client id" },
      { ...base, redirectPort: 80 },
      { ...base, redirectPort: 70000 },
      { ...base, redirectPort: 8400.5 },
      { ...base, label: "Evil\u001b[2J" },
      { ...base, label: "" },
    ];
    for (const entry of badEntries) {
      expect(() => parseSentropicUserConfig({ sentropic: { federations: [entry] } }), JSON.stringify(entry)).toThrow();
    }
    expect(() =>
      parseSentropicUserConfig({
        sentropic: { federations: [base, { ...base, mcpUrl: "https://mcp2.alpha.example.test/api/v1/mcp" }] },
      }),
    ).toThrow(/duplicate federation/i);
    expect(() =>
      parseSentropicUserConfig({
        sentropic: { defaultFederation: "missing-mesh", federations: [base] },
      }),
    ).toThrow(/defaultFederation/i);

    const home = freshDir();
    writeUserConfig(home, `{"sentropic": "${SENTINEL}`);
    let caught: unknown;
    try {
      resolvePublishConfig({ H2A_SENTROPIC_HOME: home }, home);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(`${(caught as Error).message}\n${inspect(caught)}`).not.toContain(SENTINEL);
  });

  it("enforces discovery checks on a declared federation: exact issuer, endpoints on issuer origin, and PKCE S256", async () => {
    const issuer = "https://auth.mesh.example.test";
    const goodDoc = {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      code_challenge_methods_supported: ["S256"],
      response_types_supported: ["code"],
    };
    for (const [label, badDoc] of [
      ["issuer mismatch", { ...goodDoc, issuer: "https://other.auth.example.test" }],
      ["authorization_endpoint off-origin", { ...goodDoc, authorization_endpoint: "https://evil.example.test/authorize" }],
      ["token_endpoint off-origin", { ...goodDoc, token_endpoint: "https://evil.example.test/token" }],
      ["revocation_endpoint off-origin", { ...goodDoc, revocation_endpoint: "https://evil.example.test/revoke" }],
      ["S256 not advertised", { ...goodDoc, code_challenge_methods_supported: ["plain"] }],
    ] as const) {
      const fetchStub: typeof fetch = async () =>
        new Response(JSON.stringify(badDoc), { status: 200, headers: { "content-type": "application/json" } });
      await expect(discoverAuthorizationServer(issuer, fetchStub, "h2a-cli"), label).rejects.toThrow();
    }
    const okFetch: typeof fetch = async () =>
      new Response(JSON.stringify(goodDoc), { status: 200, headers: { "content-type": "application/json" } });
    const meta = await discoverAuthorizationServer(issuer, okFetch, "h2a-cli");
    expect(meta.issuer).toBe(issuer);
    expect(meta.authorizationEndpoint).toBe(`${issuer}/oauth/authorize`);
    expect(meta.tokenEndpoint).toBe(`${issuer}/oauth/token`);
  });

  it("applies selection precedence: flag (--federation) > env (H2A_SENTROPIC_FEDERATION) > config default > built-in (preprod)", () => {
    const home = freshDir();
    // 1. Built-in default (no user config, no env, no flag) -> preprod.
    const builtIn = resolvePublishConfig({ H2A_SENTROPIC_HOME: home }, home);
    expect(builtIn.federation).toBe("preprod");
    expect(builtIn.issuer).toBe(SENTROPIC_ENVIRONMENTS.preprod.issuer);

    writeUserConfig(home, {
      sentropic: {
        defaultFederation: "alpha",
        federations: [
          {
            name: "alpha",
            issuer: "https://auth.alpha.example.test",
            mcpUrl: "https://mcp.alpha.example.test/api/v1/mcp",
            clientId: "alpha-cli",
            label: "Alpha",
          },
          {
            name: "beta",
            issuer: "https://auth.beta.example.test",
            mcpUrl: "https://mcp.beta.example.test/api/v1/mcp",
            clientId: "beta-cli",
            label: "Beta",
          },
          {
            name: "gamma",
            issuer: "https://auth.gamma.example.test",
            mcpUrl: "https://mcp.gamma.example.test/api/v1/mcp",
            clientId: "gamma-cli",
            redirectPort: 18444,
            label: "Gamma",
          },
        ],
      },
    });

    // 2. Config default beats built-in.
    const fromConfig = resolvePublishConfig({ H2A_SENTROPIC_HOME: home }, home);
    expect(fromConfig.federation).toBe("alpha");
    expect(fromConfig.issuer).toBe("https://auth.alpha.example.test");
    expect(fromConfig.clientId).toBe("alpha-cli");

    // 3. Env beats config default (both federation name and endpoint/client overrides).
    const fromEnvName = resolvePublishConfig(
      { H2A_SENTROPIC_HOME: home, H2A_SENTROPIC_FEDERATION: "beta" },
      home,
    );
    expect(fromEnvName.federation).toBe("beta");
    expect(fromEnvName.issuer).toBe("https://auth.beta.example.test");
    expect(fromEnvName.clientId).toBe("beta-cli");

    const fromEnvOverride = resolvePublishConfig(
      {
        H2A_SENTROPIC_HOME: home,
        H2A_SENTROPIC_ISSUER: "https://override.auth.example.test",
        H2A_SENTROPIC_CLIENT_ID: "override-cli",
      },
      home,
    );
    expect(fromEnvOverride.federation).toBe("alpha");
    expect(fromEnvOverride.issuer).toBe("https://override.auth.example.test");
    expect(fromEnvOverride.clientId).toBe("override-cli");

    // 4. Flag (--federation) beats env, config default and built-in.
    const fromFlag = resolvePublishConfig(
      {
        H2A_SENTROPIC_HOME: home,
        H2A_SENTROPIC_FEDERATION: "beta",
        H2A_SENTROPIC_ISSUER: "https://override.auth.example.test",
        H2A_SENTROPIC_CLIENT_ID: "override-cli",
      },
      home,
      { federation: "gamma" },
    );
    expect(fromFlag.federation).toBe("gamma");
    expect(fromFlag.issuer).toBe("https://auth.gamma.example.test");
    expect(fromFlag.mcpUrl).toBe("https://mcp.gamma.example.test/api/v1/mcp");
    expect(fromFlag.clientId).toBe("gamma-cli");
    expect(fromFlag.redirectPort).toBe(18444);
    expect(fromFlag.label).toBe("Gamma");
  });

  it("defaults to h2a-cli and an ephemeral port only for built-in preprod while honoring client ID overrides", () => {
    const home = freshDir();
    const defaults = resolvePublishConfig({ H2A_SENTROPIC_HOME: home }, home);
    expect(defaults.federation).toBe("preprod");
    expect(defaults.builtIn).toBe(true);
    expect(defaults.clientId).toBe("h2a-cli");
    expect(defaults.redirectPort).toBe(0);
    expect(defaults.scopes).toEqual(PREPROD_SCOPES);

    const envOverride = resolvePublishConfig(
      {
        H2A_SENTROPIC_HOME: home,
        H2A_SENTROPIC_CLIENT_ID: "override-cli",
        H2A_SENTROPIC_REDIRECT_PORT: "18999",
      },
      home,
    );
    expect(envOverride.clientId).toBe("override-cli");
    expect(envOverride.redirectPort).toBe(0);

    writeUserConfig(home, {
      sentropic: {
        defaultFederation: "alpha",
        federations: [
          {
            name: "alpha",
            issuer: "https://auth.alpha.example.test",
            mcpUrl: "https://mcp.alpha.example.test/api/v1/mcp",
            clientId: "alpha-cli",
          },
          {
            name: "preprod",
            issuer: "https://preprod.auth.sent-tech.ca",
            mcpUrl: "https://preprod.sentropic.sent-tech.ca/api/v1/mcp",
            clientId: "custom-cli",
            redirectPort: 18444,
          },
        ],
      },
    });
    const alpha = resolvePublishConfig({ H2A_SENTROPIC_HOME: home }, home);
    expect(alpha.federation).toBe("alpha");
    expect(alpha.clientId).toBe("alpha-cli");
    expect(alpha.redirectPort).toBe(0);
    expect(alpha.scopes).toBeUndefined();

    // Non-regression: H2A_SENTROPIC_REDIRECT_PORT still applies to declared federations.
    const alphaEnvPort = resolvePublishConfig({ H2A_SENTROPIC_HOME: home, H2A_SENTROPIC_REDIRECT_PORT: "18999" }, home);
    expect(alphaEnvPort.redirectPort).toBe(18999);
    expect(() => resolvePublishConfig({ H2A_SENTROPIC_HOME: home, H2A_SENTROPIC_REDIRECT_PORT: "80" }, home)).toThrow(
      /H2A_SENTROPIC_REDIRECT_PORT/u,
    );

    const explicitPreprod = resolvePublishConfig({ H2A_SENTROPIC_HOME: home }, home, { federation: "preprod" });
    expect(explicitPreprod.federation).toBe("preprod");
    expect(explicitPreprod.builtIn).toBe(false);
    expect(explicitPreprod.clientId).toBe("custom-cli");
    expect(explicitPreprod.redirectPort).toBe(18444);
    expect(explicitPreprod.scopes).toBeUndefined();
  });

  it("signs in to multiple federations at once, records federation in workspace bindings, and lists all federations in status", async () => {
    const fAlpha = await fake({ sub: "user-alpha", tid: "tenant-alpha" });
    const fBeta = await fake({
      sub: "user-beta",
      tid: "tenant-beta",
      directory: [{ workspaceRef: "ws-beta-1", name: "Beta One", role: "admin", publishable: true }],
    });
    const dir = freshDir();
    writeUserConfig(dir, {
      sentropic: {
        defaultFederation: "alpha",
        federations: [
          {
            name: "alpha",
            issuer: fAlpha.asUrl,
            mcpUrl: fAlpha.mcpUrl,
            clientId: CLIENT_ID,
            label: "Alpha Federation",
          },
          {
            name: "beta",
            issuer: fBeta.asUrl,
            mcpUrl: fBeta.mcpUrl,
            clientId: CLIENT_ID,
            label: "Beta Federation",
          },
        ],
      },
    });
    const baseEnv = { H2A_SENTROPIC_HOME: dir };

    // Sign in to both federations simultaneously.
    const loginAlpha = await runCli(["login", "--federation", "alpha"], {
      env: baseEnv,
      homeDir: () => dir,
      openBrowser: simulatedBrowser().open,
    });
    expect(loginAlpha.code, loginAlpha.err).toBe(0);

    const loginBeta = await runCli(["login", "--federation", "beta"], {
      env: baseEnv,
      homeDir: () => dir,
      openBrowser: simulatedBrowser().open,
    });
    expect(loginBeta.code, loginBeta.err).toBe(0);

    // Bind local workspace independently on each federation; each binding records its federation name.
    const bindAlpha = await runCli(["bind", BOUND, "--federation", "alpha"], { env: baseEnv, homeDir: () => dir });
    expect(bindAlpha.code, bindAlpha.err).toBe(0);
    const bindBeta = await runCli(["bind", "ws-beta-1", "--federation", "beta"], { env: baseEnv, homeDir: () => dir });
    expect(bindBeta.code, bindBeta.err).toBe(0);

    const alphaBinding = readBinding(serverKey(fAlpha.mcpUrl), LOCAL_WS, dir);
    const betaBinding = readBinding(serverKey(fBeta.mcpUrl), LOCAL_WS, dir);
    expect(alphaBinding).toMatchObject({
      localWorkspace: LOCAL_WS,
      federation: "alpha",
      workspaceId: BOUND,
      subject: "user-alpha",
      tenantId: "tenant-alpha",
    });
    expect(betaBinding).toMatchObject({
      localWorkspace: LOCAL_WS,
      federation: "beta",
      workspaceId: "ws-beta-1",
      subject: "user-beta",
      tenantId: "tenant-beta",
    });

    // `status` without --federation lists all declared federations (and never prints a token).
    const statusAll = await runCli(["status"], { env: baseEnv, homeDir: () => dir });
    expect(statusAll.code, statusAll.err).toBe(0);
    expect(statusAll.out).toContain("sentropic alpha");
    expect(statusAll.out).toContain("Alpha Federation");
    expect(statusAll.out).toContain("user-alpha");
    expect(statusAll.out).toContain(BOUND);
    expect(statusAll.out).toContain("sentropic beta");
    expect(statusAll.out).toContain("Beta Federation");
    expect(statusAll.out).toContain("user-beta");
    expect(statusAll.out).toContain("ws-beta-1");
    expect(statusAll.out).toContain("sentropic preprod");
    expect(statusAll.out).not.toContain(SENTINEL);

    const statusJsonRun = await runCli(["status", "--json"], { env: baseEnv, homeDir: () => dir });
    expect(statusJsonRun.code).toBe(0);
    expect(statusJsonRun.out).not.toContain(SENTINEL);
    const parsed = JSON.parse(statusJsonRun.out) as {
      federation: string;
      defaultFederation: string;
      federations: Array<{ federation: string; loggedIn: boolean; subject: string | null; binding: { workspaceId: string; federation?: string } | null }>;
    };
    expect(parsed.federation).toBe("alpha");
    expect(parsed.defaultFederation).toBe("alpha");
    expect(parsed.federations.map((f) => f.federation)).toEqual(["preprod", "prod", "alpha", "beta"]);
    expect(parsed.federations.find((f) => f.federation === "alpha")).toMatchObject({
      loggedIn: true,
      subject: "user-alpha",
      binding: { workspaceId: BOUND, federation: "alpha" },
    });
    expect(parsed.federations.find((f) => f.federation === "beta")).toMatchObject({
      loggedIn: true,
      subject: "user-beta",
      binding: { workspaceId: "ws-beta-1", federation: "beta" },
    });

    // Unbinding and logging out on beta leaves alpha's binding and session intact.
    expect((await runCli(["unbind", "--federation", "beta"], { env: baseEnv, homeDir: () => dir })).code).toBe(0);
    expect(readBinding(serverKey(fBeta.mcpUrl), LOCAL_WS, dir)).toBeUndefined();
    expect(readBinding(serverKey(fAlpha.mcpUrl), LOCAL_WS, dir)?.workspaceId).toBe(BOUND);

    expect((await runCli(["logout", "--federation", "beta"], { env: baseEnv, homeDir: () => dir })).code).toBe(0);
    expect(storedToken(fBeta, dir)).toBeUndefined();
    expect(storedToken(fAlpha, dir)?.subject).toBe("user-alpha");
  });

  it("tools accepts any declared federation via --federation, keeps --preprod as an alias for preprod, and refuses undeclared servers or cross-federation tokens", async () => {
    const fAlpha = await fake({
      directory: [{ workspaceRef: "ws-alpha-1", name: "Alpha Workspace", role: "editor", publishable: true }],
    });
    const fPreprod = await fake();
    const dir = freshDir();
    writeUserConfig(dir, {
      sentropic: {
        federations: [
          {
            name: "alpha",
            issuer: fAlpha.asUrl,
            mcpUrl: fAlpha.mcpUrl,
            clientId: CLIENT_ID,
          },
        ],
      },
    });
    const baseEnv = { H2A_SENTROPIC_HOME: dir };

    expect(
      (await runCli(["login", "--federation", "alpha"], { env: baseEnv, homeDir: () => dir, openBrowser: simulatedBrowser().open })).code,
    ).toBe(0);
    expect((await runCli(["bind", "ws-alpha-1", "--federation", "alpha"], { env: baseEnv, homeDir: () => dir })).code).toBe(0);

    // 1. `tools --federation alpha` succeeds on the declared federation.
    const toolsAlpha = await runCli(["tools", "--federation", "alpha"], { env: baseEnv, homeDir: () => dir });
    expect(toolsAlpha.code, toolsAlpha.err).toBe(0);
    expect(toolsAlpha.out).toContain("artifacts_publish");
    expect(
      (fAlpha.rsRequests.filter((r) => r.body.method === "tools/list").at(-1)!.body.params as { workspaceRef?: string }).workspaceRef,
    ).toBe("ws-alpha-1");

    // 2. `--preprod` remains an alias for `--federation preprod`, and conflicts with `--federation alpha`.
    expect((await login(fPreprod, dir)).run.code).toBe(0);
    const viaPreprodAlias = await runCli(["tools", "--preprod"], { env: fPreprod.env(dir), homeDir: () => dir });
    expect(viaPreprodAlias.code, viaPreprodAlias.err).toBe(0);
    const viaExplicitPreprod = await runCli(["tools", "--federation", "preprod"], { env: fPreprod.env(dir), homeDir: () => dir });
    expect(viaExplicitPreprod.code, viaExplicitPreprod.err).toBe(0);
    const conflict = await runCli(["tools", "--preprod", "--federation", "alpha"], { env: baseEnv, homeDir: () => dir });
    expect(conflict.code).toBe(1);
    expect(conflict.err).toMatch(/--preprod/);

    // 3. Undeclared federation name is refused before any network call.
    const unknownFed = await runCli(["tools", "--federation", "undeclared"], { env: baseEnv, homeDir: () => dir });
    expect(unknownFed.code).toBe(1);
    expect(unknownFed.err).toMatch(/unknown federation/i);

    // 4. Anti-exfiltration: a token whose audience is for another federation is refused before reaching the RS.
    const alphaToken = storedToken(fAlpha, dir)!;
    writeAuth({ ...alphaToken, server: serverKey(fPreprod.mcpUrl), issuer: fPreprod.asUrl }, dir);
    const beforePreprodCalls = fPreprod.rsRequests.length;
    const crossToken = await runCli(["tools", "--federation", "preprod"], { env: fPreprod.env(dir), homeDir: () => dir });
    expect(crossToken.code).toBe(1);
    expect(crossToken.err).toMatch(/audience/i);
    expect(fPreprod.rsRequests.length).toBe(beforePreprodCalls);
  });

  it("validates refreshed access token claims and refuses a refresh that changes the subject (P3-1)", async () => {
    const f = await fake({ refresh: true });
    const dir = freshDir();
    expect((await login(f, dir)).run.code).toBe(0);
    const first = storedToken(f, dir)!;
    f.opts.sub = "different-subject";
    const run = await runCli(["tools", "--preprod"], { env: f.env(dir), now: () => Date.now() + 2 * HOUR });
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/another subject/);
    expect(storedToken(f, dir)?.accessToken).toBe(first.accessToken);
    expect(f.rsRequests).toHaveLength(0);
  });

  it("ignores an empty or malformed WWW-Authenticate error code so the JSON-RPC error code still surfaces (P3-3)", async () => {
    const f = await fake();
    const dir = freshDir();
    expect((await login(f, dir)).run.code).toBe(0);
    const token = storedToken(f, dir)!;
    const customFetch: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (body.method === "initialize" || body.method === "notifications/initialized") return fetch(input, init);
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, error: { code: -32003, message: "access_denied" } }),
        {
          status: 403,
          headers: {
            "content-type": "application/json",
            "www-authenticate": 'Bearer error=""',
          },
        },
      );
    };
    const mcp = await openMcpSession({ fetch: customFetch, mcpUrl: f.mcpUrl, token, clientVersion: "test" });
    await expect(mcp.listTools(BOUND)).rejects.toThrow(/access_denied/);
  });

  it("closes a preconnected non-idle socket on timeout and awaits the shared close promise (P3-2)", async () => {
    const receiver = await startLoopbackReceiver({
      port: 0,
      state: "expected-state-12345678901234567890",
      issuer: "https://auth.example.test",
      requireIss: true,
      timeoutMs: 80,
    });
    const port = Number(new URL(receiver.redirectUri).port);
    const socket = connect(port, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    // Send a partial HTTP request line so the socket is non-idle when the timeout fires.
    socket.write("GET /call");
    await expect(receiver.code).rejects.toThrow(/no sign-in response/);
    await receiver.close();
    socket.destroy();
    await expect(fetch(receiver.redirectUri)).rejects.toThrow();
  });

  it("enforces anti-exfiltration across all paths (workspaces, bind, logout, tools, usableStoredToken, assertDeclaredResourceServer) via a single guard (P1-1)", async () => {
    const fAlpha = await fake({
      directory: [{ workspaceRef: "ws-alpha-1", name: "Alpha Workspace", role: "editor", publishable: true }],
    });
    const fForeign = await fake({ refresh: true });
    const dir = freshDir();
    writeUserConfig(dir, {
      sentropic: {
        defaultFederation: "alpha",
        federations: [
          {
            name: "alpha",
            issuer: fAlpha.asUrl,
            mcpUrl: fAlpha.mcpUrl,
            clientId: CLIENT_ID,
          },
        ],
      },
    });
    const baseEnv = { H2A_SENTROPIC_HOME: dir };
    expect(
      (await runCli(["login", "--federation", "alpha"], { env: baseEnv, homeDir: () => dir, openBrowser: simulatedBrowser().open })).code,
    ).toBe(0);

    // 1. `workspaces` and `bind` refuse an undeclared MCP URL (off-origin or undeclared path on same origin) before any network call.
    const sameOriginOtherPath = `${new URL(fAlpha.mcpUrl).origin}/other/mcp`;
    const beforeAlphaRs = fAlpha.rsRequests.length;
    const beforeForeignRs = fForeign.rsRequests.length;
    for (const badMcpUrl of [fForeign.mcpUrl, sameOriginOtherPath, "https://undeclared.example.test/api/v1/mcp"]) {
      for (const cmd of [["workspaces"], ["bind", "ws-alpha-1"]]) {
        const res = await runCli(cmd, {
          env: { ...baseEnv, H2A_SENTROPIC_MCP_URL: badMcpUrl },
          homeDir: () => dir,
        });
        expect(res.code, `${cmd.join(" ")} with ${badMcpUrl}`).toBe(1);
        expect(res.err).toMatch(/limited to/);
      }
    }
    const toolsUndeclared = await runCli(["tools", "--preprod"], {
      env: { ...baseEnv, H2A_SENTROPIC_FEDERATION: "preprod", H2A_SENTROPIC_MCP_URL: "https://undeclared.example.test/api/v1/mcp" },
      homeDir: () => dir,
    });
    expect(toolsUndeclared.code).toBe(1);
    expect(toolsUndeclared.err).toMatch(/limited to/);
    expect(fAlpha.rsRequests.length).toBe(beforeAlphaRs);
    expect(fForeign.rsRequests.length).toBe(beforeForeignRs);

    // 2. A stored token without a readable JWT `aud` matching `rt.config.mcpUrl` is refused on `workspaces`, `bind`, and `tools`.
    const validToken = storedToken(fAlpha, dir)!;
    const noAudJwt = jwt({ iss: fAlpha.asUrl, sub: SUBJECT, exp: Math.floor(Date.now() / 1000) + 3600, client_id: CLIENT_ID, tid: TENANT });
    writeAuth({ ...validToken, accessToken: noAudJwt }, dir);
    for (const cmd of [["workspaces", "--federation", "alpha"], ["bind", "ws-alpha-1", "--federation", "alpha"], ["tools", "--federation", "alpha"]]) {
      const res = await runCli(cmd, { env: baseEnv, homeDir: () => dir });
      expect(res.code, cmd.join(" ")).toBe(1);
      expect(res.err).toMatch(/audience/i);
    }
    expect(fAlpha.rsRequests.length).toBe(beforeAlphaRs);

    // 3. `logout` never contacts a foreign/mismatched `token.issuer` in `h2a-auth.json`: removes locally only (`server = "skipped"`).
    writeAuth({ ...validToken, issuer: fForeign.asUrl, refreshToken: `rt-${SENTINEL}` }, dir);
    const beforeForeignDiscovery = fForeign.discoveryRequests.length;
    const beforeForeignRevoke = fForeign.revokeRequests.length;
    const logoutForeign = await runCli(["logout", "--federation", "alpha"], { env: baseEnv, homeDir: () => dir });
    expect(logoutForeign.code, logoutForeign.err).toBe(0);
    expect(fForeign.discoveryRequests.length).toBe(beforeForeignDiscovery);
    expect(fForeign.revokeRequests.length).toBe(beforeForeignRevoke);
    expect(storedToken(fAlpha, dir)).toBeUndefined();

    // 4. `assertDeclaredResourceServer` on built-in `preprod` rejects a loopback `mcpUrl` paired with a non-loopback `issuer`,
    //    and rejects a loopback port belonging to another declared federation (`otherDeclaredServers`).
    const loopbackPreprodWithEvilIssuer = resolvePublishConfig(
      {
        H2A_SENTROPIC_HOME: dir,
        H2A_SENTROPIC_FEDERATION: "preprod",
        H2A_SENTROPIC_MCP_URL: fForeign.mcpUrl,
        H2A_SENTROPIC_ISSUER: "https://evil.auth.example.test",
      },
      dir,
    );
    expect(() => assertDeclaredResourceServer(loopbackPreprodWithEvilIssuer)).toThrow(/limited to/);

    const preprodStealingAlphaPort = resolvePublishConfig(
      {
        H2A_SENTROPIC_HOME: dir,
        H2A_SENTROPIC_FEDERATION: "preprod",
        H2A_SENTROPIC_MCP_URL: fAlpha.mcpUrl,
        H2A_SENTROPIC_ISSUER: fAlpha.asUrl,
      },
      dir,
    );
    expect(() => assertDeclaredResourceServer(preprodStealingAlphaPort)).toThrow(/limited to/);
  });

  it("refuses loopback endpoint overrides for built-in prod", () => {
    const config = resolvePublishConfig(
      {
        H2A_SENTROPIC_FEDERATION: "prod",
        H2A_SENTROPIC_MCP_URL: "http://127.0.0.1:12345/mcp",
        H2A_SENTROPIC_ISSUER: "http://127.0.0.1:12346",
      },
      undefined,
      { userConfig: {} },
    );

    expect(() => assertDeclaredResourceServer(config)).toThrow(
      `the MCP probe for federation "prod" is limited to its declared resource server (${config.declaredMcpUrl});`,
    );
  });

  it("enforces flag > env > config > built-in precedence for --federation preprod and --preprod so env overrides never replace an explicitly selected federation (P2-1)", async () => {
    const fBeta = await fake({ refresh: true, sub: "user-beta", tid: "tenant-beta" });
    const home = freshDir();
    writeUserConfig(home, {
      sentropic: {
        defaultFederation: "alpha",
        federations: [
          {
            name: "alpha",
            issuer: "https://auth.alpha.example.test",
            mcpUrl: "https://mcp.alpha.example.test/api/v1/mcp",
            clientId: "alpha-cli",
          },
          {
            name: "beta",
            issuer: fBeta.asUrl,
            mcpUrl: fBeta.mcpUrl,
            clientId: CLIENT_ID,
          },
        ],
      },
    });

    // Sign in to beta first.
    expect(
      (await runCli(["login", "--federation", "beta"], {
        env: { H2A_SENTROPIC_HOME: home },
        homeDir: () => home,
        openBrowser: simulatedBrowser().open,
      })).code,
    ).toBe(0);
    expect(storedToken(fBeta, home)?.subject).toBe("user-beta");

    // Env targets `beta` (or config default `alpha`) with H2A_SENTROPIC_* overrides, while CLI explicitly selects `preprod`.
    const envWithOverrides = {
      H2A_SENTROPIC_HOME: home,
      H2A_SENTROPIC_FEDERATION: "beta",
      H2A_SENTROPIC_ISSUER: fBeta.asUrl,
      H2A_SENTROPIC_MCP_URL: fBeta.mcpUrl,
      H2A_SENTROPIC_CLIENT_ID: "override-cli",
      H2A_SENTROPIC_REDIRECT_PORT: "18999",
    };
    for (const opts of [{ federation: "preprod" }, { preprod: true }] as const) {
      const resolved = resolvePublishConfig(envWithOverrides, home, opts);
      expect(resolved.federation).toBe("preprod");
      expect(resolved.issuer).toBe(SENTROPIC_ENVIRONMENTS.preprod.issuer);
      expect(resolved.mcpUrl).toBe(SENTROPIC_ENVIRONMENTS.preprod.mcpUrl);
      expect(resolved.clientId).toBe("h2a-cli");
      expect(resolved.redirectPort).toBe(0);
      expect(resolved.scopes).toEqual(PREPROD_SCOPES);
    }

    // `logout --federation preprod` under those env vars must NOT revoke or delete `beta`'s token.
    const logoutPreprod = await runCli(["logout", "--federation", "preprod"], {
      env: envWithOverrides,
      homeDir: () => home,
    });
    expect(logoutPreprod.code, logoutPreprod.err).toBe(0);
    expect(fBeta.revokeRequests).toHaveLength(0);
    expect(storedToken(fBeta, home)?.subject).toBe("user-beta");
  });

  it("isolates two federations on the same origin in the token store and bindings by federation + issuer + resource, and safely migrates legacy single-server records (P2-2)", async () => {
    const fA = await fake({
      sub: "user-fed-a",
      tid: "tenant-a",
      directory: [{ workspaceRef: "ws-a-1", name: "Workspace A", role: "editor", publishable: true }],
    });
    const fB = await fake({
      sub: "user-fed-b",
      tid: "tenant-b",
      directory: [{ workspaceRef: "ws-b-1", name: "Workspace B", role: "admin", publishable: true }],
    });
    // Mount fB's MCP endpoint on fA's RS origin under `/b/mcp` so both federations share the exact same origin.
    fA.mountSameOriginRs("/b/mcp", fB);
    expect(serverKey(fA.mcpUrl)).toBe(serverKey(fB.mcpUrl));

    const dir = freshDir();
    writeUserConfig(dir, {
      sentropic: {
        defaultFederation: "fed-a",
        federations: [
          {
            name: "fed-a",
            issuer: fA.asUrl,
            mcpUrl: fA.mcpUrl,
            clientId: CLIENT_ID,
            label: "Mesh A",
          },
          {
            name: "fed-b",
            issuer: fB.asUrl,
            mcpUrl: fB.mcpUrl,
            clientId: CLIENT_ID,
            label: "Mesh B",
          },
        ],
      },
    });
    const baseEnv = { H2A_SENTROPIC_HOME: dir };

    // 1. Seed a legacy single-server token and a legacy single-server binding for `fed-a` (keyed by origin only, no federation/resource fields).
    const legacyJwt = jwt({
      iss: fA.asUrl,
      sub: "user-legacy-a",
      aud: fA.mcpUrl,
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      client_id: CLIENT_ID,
      tid: "tenant-a",
      scope: PUBLISH_SCOPES.join(" "),
    });
    writeFileSync(
      authFilePath(dir),
      `${JSON.stringify({ [serverKey(fA.mcpUrl)]: { server: serverKey(fA.mcpUrl), issuer: fA.asUrl, accessToken: legacyJwt, expiresAt: new Date(Date.now() + HOUR).toISOString(), subject: "user-legacy-a" } }, null, 2)}\n`,
      { mode: 0o600 },
    );
    writeBinding(
      {
        localWorkspace: LOCAL_WS,
        server: serverKey(fA.mcpUrl),
        workspaceId: "ws-a-1",
        tenantId: "tenant-a",
        subject: "user-legacy-a",
        boundAt: "2026-11-15T00:00:00.000Z",
      },
      dir,
    );

    // `status` migrates `fed-a`'s legacy record safely and does NOT leak it as `fed-b`'s session or binding.
    const statusAfterMigration = JSON.parse((await runCli(["status", "--json"], { env: baseEnv, homeDir: () => dir })).out) as {
      federations: Array<{ federation: string; loggedIn: boolean; subject: string | null; binding: { workspaceId: string } | null }>;
    };
    const migA = statusAfterMigration.federations.find((f) => f.federation === "fed-a")!;
    const migB = statusAfterMigration.federations.find((f) => f.federation === "fed-b")!;
    expect(migA).toMatchObject({ loggedIn: true, subject: "user-legacy-a", binding: { workspaceId: "ws-a-1" } });
    expect(migB).toMatchObject({ loggedIn: false, subject: null, binding: null });

    // 2. Log in and bind on both same-origin federations simultaneously: neither overwrites the other.
    expect(
      (await runCli(["login", "--federation", "fed-a"], { env: baseEnv, homeDir: () => dir, openBrowser: simulatedBrowser().open })).code,
    ).toBe(0);
    expect(
      (await runCli(["login", "--federation", "fed-b"], { env: baseEnv, homeDir: () => dir, openBrowser: simulatedBrowser().open })).code,
    ).toBe(0);
    expect((await runCli(["bind", "ws-a-1", "--federation", "fed-a"], { env: baseEnv, homeDir: () => dir })).code).toBe(0);
    expect((await runCli(["bind", "ws-b-1", "--federation", "fed-b"], { env: baseEnv, homeDir: () => dir })).code).toBe(0);

    const statusBoth = JSON.parse((await runCli(["status", "--json"], { env: baseEnv, homeDir: () => dir })).out) as {
      federations: Array<{ federation: string; loggedIn: boolean; subject: string | null; binding: { workspaceId: string; federation?: string } | null }>;
    };
    expect(statusBoth.federations.find((f) => f.federation === "fed-a")).toMatchObject({
      loggedIn: true,
      subject: "user-fed-a",
      binding: { workspaceId: "ws-a-1", federation: "fed-a" },
    });
    expect(statusBoth.federations.find((f) => f.federation === "fed-b")).toMatchObject({
      loggedIn: true,
      subject: "user-fed-b",
      binding: { workspaceId: "ws-b-1", federation: "fed-b" },
    });

    // 3. `tools` works independently on each same-origin federation.
    expect((await runCli(["tools", "--federation", "fed-a"], { env: baseEnv, homeDir: () => dir })).code).toBe(0);
    expect((await runCli(["tools", "--federation", "fed-b"], { env: baseEnv, homeDir: () => dir })).code).toBe(0);

    // 4. `unbind` and `logout` on `fed-b` leave `fed-a`'s session and binding intact.
    expect((await runCli(["unbind", "--federation", "fed-b"], { env: baseEnv, homeDir: () => dir })).code).toBe(0);
    expect((await runCli(["logout", "--federation", "fed-b"], { env: baseEnv, homeDir: () => dir })).code).toBe(0);

    const statusAfterLogoutB = JSON.parse((await runCli(["status", "--json"], { env: baseEnv, homeDir: () => dir })).out) as {
      federations: Array<{ federation: string; loggedIn: boolean; subject: string | null; binding: { workspaceId: string } | null }>;
    };
    expect(statusAfterLogoutB.federations.find((f) => f.federation === "fed-a")).toMatchObject({
      loggedIn: true,
      subject: "user-fed-a",
      binding: { workspaceId: "ws-a-1" },
    });
    expect(statusAfterLogoutB.federations.find((f) => f.federation === "fed-b")).toMatchObject({
      loggedIn: false,
      subject: null,
      binding: null,
    });
  });

  it("prints --federation <name> on bind -32603 warning, warns in status on a cross-federation binding, and names another federation in boundByAnotherAccount (P3-2)", async () => {
    const fAlpha = await fake({ workspacesTool: false });
    const dir = freshDir();
    writeUserConfig(dir, {
      sentropic: {
        defaultFederation: "alpha",
        federations: [
          {
            name: "alpha",
            issuer: fAlpha.asUrl,
            mcpUrl: fAlpha.mcpUrl,
            clientId: CLIENT_ID,
          },
        ],
      },
    });
    const baseEnv = { H2A_SENTROPIC_HOME: dir };
    expect(
      (await runCli(["login", "--federation", "alpha"], { env: baseEnv, homeDir: () => dir, openBrowser: simulatedBrowser().open })).code,
    ).toBe(0);

    // 1. `-32603` on `bind` under `--federation alpha` suggests `h2a cluster tools --cluster alpha`.
    const bindWarn = await runCli(["bind", "ws-unreadable", "--federation", "alpha"], { env: baseEnv, homeDir: () => dir });
    expect(bindWarn.code, bindWarn.err).toBe(0);
    expect(bindWarn.err).toContain("h2a cluster tools --cluster alpha");
    expect(bindWarn.err).not.toContain("tools --preprod");

    // 2. A binding recorded with another `federation` triggers a warning in `status` and is refused by `tools` naming another federation.
    const slotPath = bindingFilePath({ federation: "alpha", issuer: fAlpha.asUrl, resource: fAlpha.mcpUrl } as unknown as string, LOCAL_WS, dir);
    const existing = JSON.parse(readFileSync(slotPath, "utf8")) as Record<string, unknown>;
    writeFileSync(slotPath, `${JSON.stringify({ ...existing, federation: "other-mesh" }, null, 2)}\n`, { mode: 0o600 });

    const statusRun = await runCli(["status", "--federation", "alpha"], { env: baseEnv, homeDir: () => dir });
    expect(statusRun.code).toBe(0);
    expect(statusRun.out).toMatch(/warning.*federation other-mesh/i);

    const toolsRun = await runCli(["tools", "--federation", "alpha"], { env: baseEnv, homeDir: () => dir });
    expect(toolsRun.code).toBe(1);
    expect(toolsRun.err).toContain("by another account or in another tenant, or under another federation");
  });
});

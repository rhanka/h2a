import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLlmMesh,
  createProviderRegistry,
  InMemoryRoutePlanner,
  MuseAdapter,
} from "@sentropic/cluster-mesh/llm-mesh";

import { sentropicDir, writePrivateMetadata } from "./config-file.js";
import { createLocalGatewayApp, startServer } from "./host.js";
import { resetSessions } from "./sessions.js";
import { resetSessionLedger } from "./ledger.js";
import { classifyGatewayRequest } from "./classifier-guard.js";

vi.mock("../claude-code-cli-lifecycle.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../claude-code-cli-lifecycle.js")>();
  return {
    ...mod,
    sweepOrphanSandboxes: vi.fn().mockResolvedValue({ swept: 0, retained: 0, skippedAlive: 0 }),
  };
});

let tempBase = "";
beforeEach(() => {
  tempBase = mkdtempSync(join(tmpdir(), "h2a-classifier-guard-"));
  const emptyBin = join(tempBase, "bin");
  mkdirSync(emptyBin, { recursive: true });
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("H2A_LLM_MESH_OWNER_SCOPE", "cli:test-owner");
  vi.stubEnv("HOME", join(tempBase, "home"));
  vi.stubEnv("XDG_RUNTIME_DIR", join(tempBase, "run"));
  vi.stubEnv("H2A_ROOT", join(tempBase, "h2a-root"));
  vi.stubEnv("PATH", emptyBin);
  resetSessions();
  resetSessionLedger();
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (tempBase) rmSync(tempBase, { recursive: true, force: true });
  tempBase = "";
});

interface Seen { modelId?: string; effort?: string }
function fakePlanner(seen: Seen[], attempts: string[] = []) {
  const runtime = createLlmMesh({
    registry: createProviderRegistry([
      new MuseAdapter({
        client: {
          async generate(req: { modelId?: string; reasoning?: { effort?: string } }) {
            seen.push({ modelId: req.modelId, effort: req.reasoning?.effort });
            return {
              id: "msg_fake", providerId: "muse" as const,
              modelId: req.modelId ?? "muse-ember-1.1", text: "ok",
              toolCalls: [], reasoning: [], warnings: [],
              finishReason: "stop" as const,
              usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
            };
          },
          async *stream(req: { modelId?: string; reasoning?: { effort?: string } }) {
            seen.push({ modelId: req.modelId, effort: req.reasoning?.effort });
            yield { type: "content_delta", data: { delta: "ok" } };
            yield { type: "done", data: { finishReason: "stop" as const, usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } } };
          },
        } as never,
      }),
    ]),
  });
  return new InMemoryRoutePlanner({
    directory: {
      async listEligible() {
        return [{
          accountRef: "synthetic-muse", diagnosticAccountRef: "acct_muse",
          ownerScopeRef: "cli:test-owner", targetProviderId: "muse",
          transportProviderId: "muse",
          supportedModelIds: ["muse-ember-1.1", "muse-ember-1.0", "muse-wonder-1.0", "muse-spark-1.3-contributor"],
          enrollmentCompletedAt: "2026-11-15T00:00:00.000Z",
          readiness: "ready" as const, revision: "r1",
        }];
      },
      async prepareAttempt({ target }: { target: { providerId: string; modelId: string; effort?: string } }) {
        attempts.push(target.modelId);
        const auth = {
          material: { type: "account-transport" as const, provider: "muse" as const, accessToken: "synthetic" },
          descriptor: { sourceType: "account-transport" as const, accountProviderId: "muse" as const },
        };
        const withRoute = <T extends Parameters<typeof runtime.generate>[0]>(req: T): T => ({
          ...req, providerId: target.providerId, modelId: target.modelId, auth,
          ...(target.effort ? { reasoning: { ...req.reasoning, effort: target.effort as never } } : {}),
        } as T);
        return {
          attemptRef: "attempt-synthetic",
          generate: (req: Parameters<typeof runtime.generate>[0]) => runtime.generate(withRoute(req)),
          stream: (req: Parameters<typeof runtime.stream>[0]) => runtime.stream(withRoute(req)),
          async recordOutcome() {}, async markCommitted() {}, async complete() {}, async releaseCancelled() {},
        };
      },
    } as never,
  });
}

const RETIRED = {
  type: "error",
  error: {
    type: "invalid_request_error",
    message: "Classifier requests disabled by gateway policy",
    details: { error_code: "auto_mode_gateway_check_retired" },
  },
};

function claudeBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "claude-opus-5-5", max_tokens: 32000, stream: false,
    thinking: { type: "adaptive" }, output_config: { effort: "high" },
    messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    metadata: { user_id: "synthetic-user" }, ...extra,
  };
}

const PROFILE_MINT_SECRET = "test-profile-mint-secret";
function ensureProfileMintSecret(): string {
  const path = join(sentropicDir(), "llm-mesh-gateway-profile-mint.json");
  try {
    const current = (JSON.parse(readFileSync(path, "utf8")) as { secret?: unknown }).secret;
    if (current === PROFILE_MINT_SECRET) return PROFILE_MINT_SECRET;
  } catch { /* absent: write below */ }
  writePrivateMetadata(path, { secret: PROFILE_MINT_SECRET });
  return PROFILE_MINT_SECRET;
}

async function mint(app: Awaited<ReturnType<typeof createLocalGatewayApp>>, profile?: string): Promise<string> {
  const res = await app.request("/v1/session", {
    method: "POST", headers: { "content-type": "application/json", ...(profile ? { "x-h2a-profile-mint-secret": ensureProfileMintSecret() } : {}) },
    body: JSON.stringify({
      sessionId: profile ? `d2-${profile}` : "plain-session",
      clientSessionId: "claude-session",
      ...(profile ? { profile } : {}),
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { gatewayToken: string }).gatewayToken;
}

async function post(
  app: Awaited<ReturnType<typeof createLocalGatewayApp>>,
  token: string,
  body: Record<string, unknown> | string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return app.request("/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": token, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("classifier guard T1-T7, T9, T10 (D2 proxied Claude sessions)", () => {
  it("T1: marked classifier with valid Opus/high mapping -> retirement 400, zero upstream", async () => {
    const seen: Seen[] = [];
    const app = await createLocalGatewayApp({ routePlanner: fakePlanner(seen), ownerScopeRef: "cli:test-owner" });
    const token = await mint(app, "claude");
    const res = await post(app, token, claudeBody({
      metadata: { user_id: JSON.stringify({ account: "x", fallback_check: 1 }) },
    }));
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual(RETIRED);
    expect(seen).toEqual([]);
  });

  it("T2: P4 replay - Sonnet classifier then unmarked Opus/no-effort -> both refused, zero upstream", async () => {
    const seen: Seen[] = [];
    const app = await createLocalGatewayApp({ routePlanner: fakePlanner(seen), ownerScopeRef: "cli:test-owner" });
    const token = await mint(app, "claude");
    const sonnet = await post(app, token, {
      model: "claude-sonnet-5", max_tokens: 64,
      messages: [{ role: "user", content: "classify" }],
      metadata: { user_id: JSON.stringify({ fallback_check: 1 }) },
    });
    expect(sonnet.status).toBe(400);
    expect(await sonnet.json()).toEqual(RETIRED);
    const opusNoEffort = claudeBody();
    delete opusNoEffort.output_config;
    const retry = await post(app, token, opusNoEffort);
    expect(retry.status).toBe(403);
    expect(await retry.json()).toMatchObject({ type: "error", error: { type: "permission_error" } });
    expect(seen).toEqual([]);
  });

  it("T3: safeguards pair, header alone, body alone -> refused 403, zero upstream", async () => {
    const seen: Seen[] = [];
    const app = await createLocalGatewayApp({ routePlanner: fakePlanner(seen), ownerScopeRef: "cli:test-owner" });
    const token = await mint(app, "claude");
    const beta = { "anthropic-beta": "dangerous-tool-use-2026-09-03" };
    for (const [body, headers] of [
      [claudeBody({ safeguards: { enabled: true } }), beta],
      [claudeBody(), beta],
      [claudeBody({ safeguards: { enabled: true } }), {}],
      [claudeBody(), { "anthropic-beta": "effort-2025-11-24,dangerous-tool-use-2026-09-03" }],
    ] as const) {
      const res = await post(app, token, body, headers);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ type: "error", error: { type: "permission_error" } });
    }
    expect(seen).toEqual([]);
  });

  it("T4: malformed metadata and ambiguous shapes -> refused, zero upstream", async () => {
    const seen: Seen[] = [];
    const app = await createLocalGatewayApp({ routePlanner: fakePlanner(seen), ownerScopeRef: "cli:test-owner" });
    const token = await mint(app, "claude");
    const cases: Array<[Record<string, unknown> | string, number]> = [
      [claudeBody({ metadata: { user_id: "{not-json" } }), 400],
      [claudeBody({ metadata: "opaque" }), 400],
      [claudeBody({ metadata: { user_id: 123 } }), 400],
      [{ max_tokens: 8, messages: [] }, 400],
      [claudeBody({ model: 42 }), 400],
      ["{broken json", 400],
    ];
    for (const [body, status] of cases) {
      const res = await post(app, token, body);
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ type: "error", error: { type: "invalid_request_error" } });
    }
    expect(seen).toEqual([]);
  });

  it("T5: ordinary Opus/high inference -> Ember/max, unchanged", async () => {
    const seen: Seen[] = [];
    const attempts: string[] = [];
    const app = await createLocalGatewayApp({ routePlanner: fakePlanner(seen, attempts), ownerScopeRef: "cli:test-owner" });
    const token = await mint(app, "claude");
    const res = await post(app, token, claudeBody());
    expect(res.status).toBe(200);
    expect(res.headers.get("x-h2a-model-rewrite")).toBe("claude-opus-5-5 -> muse-ember-1.1");
    expect(seen).toEqual([{ modelId: "muse-ember-1.1", effort: "max" }]);
    // Anti-vacuity for T7: the attempt counter really counts planner attempts.
    expect(attempts).toEqual(["muse-ember-1.1"]);
  });

  it("T6: missing effort cannot be normalized into an admitted route", async () => {
    const seen: Seen[] = [];
    const app = await createLocalGatewayApp({
      modelRewrites: [{ match: { model: "claude-opus-5-5" }, target: { model: "muse-ember-1.0", effort: "max" } }],
      routePlanner: fakePlanner(seen), ownerScopeRef: "cli:test-owner",
    });
    const token = await mint(app, "claude");
    const noEffort = claudeBody(); delete noEffort.output_config;
    const thinkingOnly = claudeBody({ thinking: { type: "enabled", budget_tokens: 64000 } });
    delete thinkingOnly.output_config;
    const bogusEffort = claudeBody({ output_config: { effort: "bogus" } });
    for (const body of [noEffort, thinkingOnly, bogusEffort]) {
      const res = await post(app, token, body);
      expect(res.status).toBe(403);
      expect(res.headers.get("x-h2a-model-rewrite")).toBeNull();
    }
    expect(seen).toEqual([]);
    // Unit: thinking budget never counts as effort.
    const verdict = classifyGatewayRequest(new Headers(), JSON.stringify(thinkingOnly), { d2: true });
    expect(verdict.refuse).toBe(true);
  });

  it("B3: D2 admission is positive - only pairs whose effective target belongs to the authorized mapping pass", async () => {
    const seen: Seen[] = [];
    const attempts: string[] = [];
    const app = await createLocalGatewayApp({
      modelRewrites: [
        { match: { model: "claude-custom-1", effort: "high" }, target: { model: "muse-ember-1.0", effort: "max" } },
        { match: { model: "claude-wildcard-1" }, target: { model: "muse-ember-1.0", effort: "max" } },
        { match: { model: "claude-opus-5-5", effort: "high" }, target: { model: "gpt-6.2-astra", effort: "high" } },
        { match: { model: "claude-sonnet-5-5", effort: "high" }, target: { model: "muse-spark-1.3-contributor", effort: "xhigh" } },
      ],
      routePlanner: fakePlanner(seen, attempts), ownerScopeRef: "cli:test-owner",
    });
    const token = await mint(app, "claude");
    // Unrecognised pairs, each carrying an explicit effort: refused, never passed through.
    for (const model of ["muse-ember-1.0", "claude-opus-4-8", "totally-unknown-1", "claude-wildcard-1"]) {
      const res = await post(app, token, { ...claudeBody(), model });
      expect(res.status, model).toBe(403);
      expect(await res.json()).toMatchObject({ type: "error", error: { type: "permission_error" } });
    }
    // Same configured model at an unmapped effort: still outside the mapping.
    const wrongEffort = await post(app, token, { ...claudeBody({ output_config: { effort: "medium" } }), model: "claude-custom-1" });
    expect(wrongEffort.status).toBe(403);
    const invalidEffort = await post(app, token, { ...claudeBody({ output_config: { effort: "unknown" } }), model: "claude-opus-5-5-high" });
    expect(invalidEffort.status).toBe(403);
    // Configured rewrites whose effective target is outside the authorized
    // D2 mapping for the requested pair are refused before routing, even
    // though the rewrite itself matches: claude-custom-1 has no canonical
    // mapping, and gpt-6.2-astra is not a canonical target of opus/high.
    const custom = await post(app, token, { ...claudeBody(), model: "claude-custom-1" });
    expect(custom.status).toBe(403);
    expect(await custom.json()).toMatchObject({ type: "error", error: { type: "permission_error" } });
    const astra = await post(app, token, claudeBody());
    expect(astra.status).toBe(403);
    expect(await astra.json()).toMatchObject({ type: "error", error: { type: "permission_error" } });
    expect(seen).toEqual([]);
    expect(attempts).toEqual([]);
    // The canonical Sonnet pair is admitted AND routed to its authorized
    // target: the launch-alias mapping muse leg for sonnet-5-5/high is
    // muse-spark-1.3-contributor at xhigh, and the configured rewrite
    // selects exactly that effective target.
    const sonnet = await post(app, token, { ...claudeBody(), model: "claude-sonnet-5-5" });
    expect(sonnet.status).toBe(200);
    expect(sonnet.headers.get("x-h2a-model-rewrite")).toBe("claude-sonnet-5-5 -> muse-spark-1.3-contributor");
    expect(seen).toEqual([{ modelId: "muse-spark-1.3-contributor", effort: "xhigh" }]);
    expect(attempts).toEqual(["muse-spark-1.3-contributor"]);
    // Unit: the same Sonnet pair without any configured rewrite is admitted
    // by the guard, its effective target staying within the mapping legs.
    const unit = classifyGatewayRequest(new Headers(), JSON.stringify({ ...claudeBody(), model: "claude-sonnet-5-5" }), { d2: true, modelRewrites: [] });
    expect(unit.refuse).toBe(false);
  });

  it("B4: contradictory profile re-acquisition over HTTP is refused 409 and mints nothing", async () => {
    const seen: Seen[] = [];
    const attempts: string[] = [];
    const app = await createLocalGatewayApp({ routePlanner: fakePlanner(seen, attempts), ownerScopeRef: "cli:test-owner" });
    const token = await mint(app, "claude");
    const conflict = await app.request("/v1/session", {
      method: "POST", headers: { "content-type": "application/json", "x-h2a-profile-mint-secret": ensureProfileMintSecret() },
      body: JSON.stringify({ sessionId: "d2-claude", clientSessionId: "claude-session", profile: "codex" }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: expect.stringMatching(/profile/) });
    // The established bearer is unchanged: still D2, still refused for a
    // marked classifier request, with zero upstream calls.
    const marked = await post(app, token, claudeBody({
      metadata: { user_id: JSON.stringify({ fallback_check: 1 }) },
    }));
    expect(marked.status).toBe(400);
    expect(await marked.json()).toEqual(RETIRED);
    expect(seen).toEqual([]);
    expect(attempts).toEqual([]);
  });

  it("B4 initial: a client-declared profile without the server-issued mint secret is refused and establishes no D2 bearer", async () => {
    const seen: Seen[] = [];
    const app = await createLocalGatewayApp({ routePlanner: fakePlanner(seen), ownerScopeRef: "cli:test-owner" });
    for (const headers of [
      { "content-type": "application/json" },
      { "content-type": "application/json", "x-h2a-profile-mint-secret": "wrong-secret" },
    ]) {
      const refused = await app.request("/v1/session", {
        method: "POST", headers,
        body: JSON.stringify({ sessionId: "b4-initial", clientSessionId: "claude-session", profile: "claude" }),
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: expect.stringMatching(/profile/) });
    }
    // Nothing was minted or established by the refused claims: the same
    // sessionId mints a plain (non-D2) bearer, whose marked request keeps
    // the previous non-D2 routing instead of the D2 retirement refusal.
    const plain = await app.request("/v1/session", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "b4-initial", clientSessionId: "claude-session" }),
    });
    expect(plain.status).toBe(201);
    const token = ((await plain.json()) as { gatewayToken: string }).gatewayToken;
    const marked = await post(app, token, claudeBody({
      metadata: { user_id: JSON.stringify({ fallback_check: 1 }) },
    }));
    expect(marked.status).toBe(200);
    expect(seen).toEqual([{ modelId: "muse-ember-1.1", effort: "max" }]);
  });

  it("T7: refusal triggers no retry, base-slot selection or provider fallback", async () => {
    const seen: Seen[] = [];
    const attempts: string[] = [];
    const app = await createLocalGatewayApp({ routePlanner: fakePlanner(seen, attempts), ownerScopeRef: "cli:test-owner" });
    const token = await mint(app, "claude");
    const res = await post(app, token, claudeBody({
      metadata: { user_id: JSON.stringify({ fallback_check: 1 }) },
    }));
    expect(res.status).toBe(400);
    expect(res.headers.get("retry-after")).toBeNull();
    expect(res.headers.get("x-should-retry")).toBeNull();
    expect(res.headers.get("x-h2a-model-rewrite")).toBeNull();
    expect(res.headers.get("x-sentropic-served")).toBeNull();
    expect(seen).toEqual([]);
    // Counted planner attempts: a refusal never reaches routing at all.
    expect(attempts).toEqual([]);
  });

  it("T9: non-D2 clients retain existing routing behaviour (exact status and target)", async () => {
    const seen: Seen[] = [];
    const attempts: string[] = [];
    const app = await createLocalGatewayApp({ routePlanner: fakePlanner(seen, attempts), ownerScopeRef: "cli:test-owner" });
    const token = await mint(app);
    const direct = await post(app, token, {
      model: "muse-ember-1.0", max_tokens: 64,
      messages: [{ role: "user", content: "ping" }],
    });
    expect(direct.status).toBe(200);
    // Claude/no-effort from a non-D2 bearer keeps the exact previous status:
    // no policy refusal - the request reaches the planner, which in this
    // fixture (account lists only muse ids) answers its ordinary 503
    // no-route for the bare Claude id, byte-identical to the pre-guard run.
    const noEffort = claudeBody(); delete noEffort.output_config;
    const legacy = await post(app, token, noEffort);
    expect(legacy.status).toBe(503);
    expect(legacy.headers.get("x-h2a-model-rewrite")).toBeNull();
    expect(await legacy.json()).toEqual({
      type: "error",
      error: { type: "api_error", message: 'No route available for model: "claude-opus-5-5"' },
    });
    // M1: the new refusals are D2-only - even a marked request keeps the
    // previous non-D2 behaviour (success on the historical Ember target).
    const marked = await post(app, token, claudeBody({
      metadata: { user_id: JSON.stringify({ fallback_check: 1 }) },
    }));
    expect(marked.status).toBe(200);
    expect(seen).toEqual([
      { modelId: "muse-ember-1.0", effort: undefined },
      { modelId: "muse-ember-1.1", effort: "max" },
    ]);
    expect(attempts).toEqual(["muse-ember-1.0", "muse-ember-1.1"]);
    // Unit: every new refusal signal is inert outside the D2 scope.
    const beta = new Headers({ "anthropic-beta": "dangerous-tool-use-2026-09-03" });
    expect(classifyGatewayRequest(beta, JSON.stringify(claudeBody({ safeguards: {} })), { d2: false }).refuse).toBe(false);
    expect(classifyGatewayRequest(new Headers(), "{broken", { d2: false }).refuse).toBe(false);
  });

  it("T10: exact retirement status/body survives every gateway layer (real HTTP transport)", async () => {
    const seen: Seen[] = [];
    const attempts: string[] = [];
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
      });
    });
    expect(port).not.toBe(3002);
    vi.stubEnv("PORT", String(port));
    const server = await startServer({ routePlanner: fakePlanner(seen, attempts), ownerScopeRef: "cli:test-owner" });
    try {
      const base = `http://127.0.0.1:${port}`;
      const mintRes = await fetch(`${base}/v1/session`, {
        method: "POST", headers: { "content-type": "application/json", "x-h2a-profile-mint-secret": ensureProfileMintSecret() },
        body: JSON.stringify({ sessionId: "t10-real-wire", clientSessionId: "claude-session", profile: "claude" }),
      });
      expect(mintRes.status).toBe(201);
      const token = ((await mintRes.json()) as { gatewayToken: string }).gatewayToken;
      const res = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": token },
        body: JSON.stringify(claudeBody({
          metadata: { user_id: JSON.stringify({ fallback_check: 1 }) },
        })),
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.text()).toBe(JSON.stringify(RETIRED));
    } finally {
      await new Promise<void>((resolve) => {
        (server as { close: (cb?: () => void) => void }).close(() => resolve());
      });
    }
    const unit = classifyGatewayRequest(new Headers(), JSON.stringify(claudeBody({
      metadata: { user_id: JSON.stringify({ fallback_check: 1 }) },
    })), { d2: true });
    expect(unit).toMatchObject({ refuse: true, status: 400, body: RETIRED });
    expect(seen).toEqual([]);
    expect(attempts).toEqual([]);
  });

  it("dedicated classifier aliases and classifier-named models get the retirement 400", async () => {
    const seen: Seen[] = [];
    const app = await createLocalGatewayApp({
      routePlanner: fakePlanner(seen), ownerScopeRef: "cli:test-owner",
      classifierModelIds: ["claude-sonnet-5"],
    });
    const token = await mint(app, "claude");
    for (const model of ["claude-sonnet-5", "claude-classifier-test"]) {
      const res = await post(app, token, { ...claudeBody(), model });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(RETIRED);
    }
    expect(seen).toEqual([]);
  });
});


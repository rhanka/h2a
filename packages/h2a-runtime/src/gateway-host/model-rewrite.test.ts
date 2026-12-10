import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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

import {
  applyModelRewrite,
  matchModelRewrite,
  validateModelRewrites,
  type GatewayModelRewrite,
} from "./config-file.js";
import { createLocalGatewayApp, startServer } from "./host.js";
import { resetSessions } from "./sessions.js";
import { resetSessionLedger } from "./ledger.js";

vi.mock("../claude-code-cli-lifecycle.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../claude-code-cli-lifecycle.js")>();
  return {
    ...mod,
    sweepOrphanSandboxes: vi
      .fn()
      .mockResolvedValue({ swept: 0, retained: 0, skippedAlive: 0 }),
  };
});

let tempBase = "";

beforeEach(() => {
  tempBase = mkdtempSync(join(tmpdir(), "h2a-gateway-rewrite-"));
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

interface SeenBackendRequest {
  modelId?: string;
  effort?: string;
  toolNames: string[];
  stream: boolean;
}

/** Fake Muse backend + synthetic in-memory account (no real account). */
function fakeMusePlanner(
  seen: SeenBackendRequest[],
  supportedModelIds: string[] = ["muse-ember-1.0"],
) {
  const runtime = createLlmMesh({
    registry: createProviderRegistry([
      new MuseAdapter({
        client: {
          async generate(req: {
            modelId?: string;
            reasoning?: { effort?: string };
            tools?: Array<{ name: string }>;
          }) {
            seen.push({
              modelId: req.modelId,
              effort: req.reasoning?.effort,
              toolNames: (req.tools ?? []).map((tool) => tool.name),
              stream: false,
            });
            const firstTool = req.tools?.[0];
            return {
              id: "msg_fake_muse",
              providerId: "muse" as const,
              modelId: req.modelId ?? "muse-ember-1.0",
              text: firstTool ? "" : "ok",
              toolCalls: firstTool
                ? [{
                    toolCallId: "toolu_fake_1",
                    providerCallId: "toolu_fake_1",
                    name: firstTool.name,
                    argumentsText: JSON.stringify({ city: "Paris" }),
                    arguments: { city: "Paris" },
                  }]
                : [],
              reasoning: [],
              warnings: [],
              finishReason: firstTool ? "tool_calls" as const : "stop" as const,
              usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
            };
          },
          async *stream(req: {
            modelId?: string;
            reasoning?: { effort?: string };
            tools?: Array<{ name: string }>;
          }) {
            seen.push({
              modelId: req.modelId,
              effort: req.reasoning?.effort,
              toolNames: (req.tools ?? []).map((tool) => tool.name),
              stream: true,
            });
            yield { type: "content_delta", data: { delta: "ok" } };
            yield {
              type: "done",
              data: {
                finishReason: "stop" as const,
                usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
              },
            };
          },
        } as never,
      }),
    ]),
  });
  return new InMemoryRoutePlanner({
    directory: {
      async listEligible() {
        return [{
          accountRef: "synthetic-muse",
          diagnosticAccountRef: "acct_muse",
          ownerScopeRef: "cli:test-owner",
          targetProviderId: "muse",
          transportProviderId: "muse",
          supportedModelIds,
          enrollmentCompletedAt: "2026-11-15T00:00:00.000Z",
          readiness: "ready" as const,
          revision: "r1",
        }];
      },
      async prepareAttempt({ target }: { target: { providerId: string; modelId: string; effort?: string } }) {
        const auth = {
          material: { type: "account-transport" as const, provider: "muse" as const, accessToken: "synthetic" },
          descriptor: { sourceType: "account-transport" as const, accountProviderId: "muse" as const },
        };
        const withRoute = <T extends Parameters<typeof runtime.generate>[0]>(req: T): T => ({
          ...req,
          providerId: target.providerId,
          modelId: target.modelId,
          auth,
          ...(target.effort
            ? { reasoning: { ...req.reasoning, effort: target.effort as never } }
            : {}),
        } as T);
        return {
          attemptRef: "attempt-synthetic",
          generate: (req: Parameters<typeof runtime.generate>[0]) => runtime.generate(withRoute(req)),
          stream: (req: Parameters<typeof runtime.stream>[0]) => runtime.stream(withRoute(req)),
          async recordOutcome() {},
          async markCommitted() {},
          async complete() {},
          async releaseCancelled() {},
        };
      },
    } as never,
  });
}

async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function withGateway<T>(
  options: Parameters<typeof startServer>[0],
  run: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const port = await freeLoopbackPort();
  expect(port).not.toBe(3002);
  vi.stubEnv("PORT", String(port));
  const server = await startServer(options);
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => {
      (server as { close: (cb?: () => void) => void }).close(() => resolve());
    });
  }
}

async function mintToken(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "rewrite-proof-session", clientSessionId: "claude-session" }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { gatewayToken: string };
  return body.gatewayToken;
}

async function postMessages(
  baseUrl: string,
  token: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": token },
    body: JSON.stringify(body),
  });
}

const EMBER_REWRITE: GatewayModelRewrite[] = [{
  match: { model: "claude-opus-5-5", effort: "medium" },
  target: { model: "muse-ember-1.0", effort: "max" },
}];

describe("gateway model rewrites (ephemeral loopback, fake Muse backend)", () => {
  it("applies the rewrite before routing and marks the response", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { modelRewrites: EMBER_REWRITE, routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postMessages(baseUrl, token, {
          model: "claude-opus-5-5-medium",
          max_tokens: 64,
          messages: [{ role: "user", content: "ping" }],
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("x-h2a-model-rewrite"))
          .toBe("claude-opus-5-5-medium -> muse-ember-1.0");
        expect(response.headers.get("x-sentropic-served"))
          .toBe("provider=muse; model=muse-ember-1.0; transport=muse");
        const body = (await response.json()) as { model?: string };
        expect(body.model).toBe("muse-ember-1.0");
      },
    );
    expect(seen).toEqual([{ modelId: "muse-ember-1.0", effort: "max", toolNames: [], stream: false }]);
  });

  it("changes nothing when the config is absent", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postMessages(baseUrl, token, {
          model: "muse-ember-1.0",
          max_tokens: 64,
          messages: [{ role: "user", content: "ping" }],
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("x-h2a-model-rewrite")).toBeNull();
        expect(response.headers.get("x-sentropic-served"))
          .toBe("provider=muse; model=muse-ember-1.0; transport=muse");
      },
    );
    expect(seen).toEqual([{ modelId: "muse-ember-1.0", effort: undefined, toolNames: [], stream: false }]);
  });

  it("falls through an effort mismatch to the owner default, never the configured target", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { modelRewrites: EMBER_REWRITE, routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postMessages(baseUrl, token, {
          model: "claude-opus-5-5-high",
          max_tokens: 64,
          messages: [{ role: "user", content: "ping" }],
        });
        // The medium rewrite does not match; the owner Opus high default
        // applies instead (planner here has no ember-1.1 account).
        expect(response.headers.get("x-h2a-model-rewrite"))
          .toBe("claude-opus-5-5-high -> muse-ember-1.1");
        expect(response.status).not.toBe(200);
      },
    );
    expect(seen).toEqual([]);
  });

  it("passes tool_use through the rewritten route", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { modelRewrites: EMBER_REWRITE, routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postMessages(baseUrl, token, {
          model: "claude-opus-5-5-medium",
          max_tokens: 64,
          messages: [{ role: "user", content: "weather in Paris?" }],
          tools: [{
            name: "get_weather",
            description: "Get the weather for a city",
            input_schema: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            },
          }],
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("x-h2a-model-rewrite"))
          .toBe("claude-opus-5-5-medium -> muse-ember-1.0");
        const body = (await response.json()) as {
          content?: Array<{ type?: string; name?: string; input?: unknown }>;
        };
        expect(body.content).toContainEqual(
          expect.objectContaining({ type: "tool_use", name: "get_weather", input: { city: "Paris" } }),
        );
      },
    );
    expect(seen).toEqual([{ modelId: "muse-ember-1.0", effort: "max", toolNames: ["get_weather"], stream: false }]);
  });

  it("passes streaming through the rewritten route", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { modelRewrites: EMBER_REWRITE, routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postMessages(baseUrl, token, {
          model: "claude-opus-5-5-medium",
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "ping" }],
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("x-h2a-model-rewrite"))
          .toBe("claude-opus-5-5-medium -> muse-ember-1.0");
        expect(response.headers.get("content-type")).toContain("text/event-stream");
        const text = await response.text();
        expect(text).toContain("ok");
        expect(text).toContain("message_stop");
      },
    );
    expect(seen).toEqual([{ modelId: "muse-ember-1.0", effort: "max", toolNames: [], stream: true }]);
  });

  it("loads the rewrites from the gateway config file", async () => {
    const home = join(tempBase, "home");
    mkdirSync(join(home, ".sentropic"), { recursive: true });
    writeFileSync(
      join(home, ".sentropic", "llm-mesh.json"),
      JSON.stringify({ modelRewrites: EMBER_REWRITE }) + "\n",
    );
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postMessages(baseUrl, token, {
          model: "claude-opus-5-5-medium",
          max_tokens: 64,
          messages: [{ role: "user", content: "ping" }],
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("x-h2a-model-rewrite"))
          .toBe("claude-opus-5-5-medium -> muse-ember-1.0");
      },
    );
    expect(seen).toEqual([{ modelId: "muse-ember-1.0", effort: "max", toolNames: [], stream: false }]);
  });

  it("refuses an unknown target at load, naming the entry", async () => {
    await expect(createLocalGatewayApp({
      modelRewrites: [{
        match: { model: "claude-opus-5-5", effort: "medium" },
        target: { model: "muse-inconnu-9.9", effort: "max" },
      }],
      routePlanner: fakeMusePlanner([]),
      ownerScopeRef: "cli:test-owner",
    })).rejects.toThrow(/modelRewrites\[0\].*muse-inconnu-9\.9/);
  });
});

describe("model rewrite matching and validation", () => {
  it("reads the requested effort from the model suffix and explicit fields only", () => {
    expect(matchModelRewrite(EMBER_REWRITE, { model: "claude-opus-5-5-medium" })?.entry)
      .toEqual(EMBER_REWRITE[0]);
    expect(matchModelRewrite(EMBER_REWRITE, {
      model: "claude-opus-5-5",
      reasoning: { effort: "medium" },
    })?.entry).toEqual(EMBER_REWRITE[0]);
    expect(matchModelRewrite(EMBER_REWRITE, {
      model: "claude-opus-5-5",
      reasoning_effort: "medium",
    })?.entry).toEqual(EMBER_REWRITE[0]);
    // A thinking budget is a token ceiling, never an effort rung.
    expect(matchModelRewrite(EMBER_REWRITE, {
      model: "claude-opus-5-5",
      thinking: { type: "enabled", budget_tokens: 64000 },
    })).toBeUndefined();
    expect(matchModelRewrite(EMBER_REWRITE, { model: "claude-opus-5-5-high" }))
      .toBeUndefined();
  });

  it("rewrites the model and effort carriers, preserving thinking", () => {
    const rewritten = applyModelRewrite({
      model: "claude-opus-5-5",
      thinking: { type: "enabled", budget_tokens: 8000 },
      messages: [],
    }, EMBER_REWRITE[0]!);
    expect(rewritten.model).toBe("muse-ember-1.0");
    expect(rewritten.reasoning).toEqual({ effort: "max" });
    expect(rewritten.thinking).toEqual({ type: "enabled", budget_tokens: 8000 });
  });

  it("refuses a disallowed target effort, chains and loops at load", () => {
    // llm-mesh 0.38.15 widened muse-ember-1.0 to low..max; "none" stays
    // outside its supported efforts and must still be refused.
    expect(() => validateModelRewrites([{
      match: { model: "claude-opus-5-5" },
      target: { model: "muse-ember-1.0", effort: "none" },
    }])).toThrow(/modelRewrites\[0\].*muse-ember-1\.0.*none/);
    expect(() => validateModelRewrites([
      { match: { model: "claude-opus-5-5" }, target: { model: "muse-wonder-1.0", effort: "max" } },
      { match: { model: "muse-wonder-1.0" }, target: { model: "muse-ember-1.0", effort: "max" } },
    ])).toThrow(/modelRewrites\[0\].*chain/);
    expect(() => validateModelRewrites([
      { match: { model: "muse-wonder-1.0" }, target: { model: "muse-ember-1.0", effort: "max" } },
      { match: { model: "muse-ember-1.0" }, target: { model: "muse-wonder-1.0", effort: "max" } },
    ])).toThrow(/chain|loop/);
    expect(validateModelRewrites(EMBER_REWRITE)).toEqual(EMBER_REWRITE);
    expect(validateModelRewrites([])).toEqual([]);
    expect(validateModelRewrites(undefined)).toEqual([]);
  });
});

/**
 * Body shaped like real Claude Code traffic (`h2a run claude --model
 * claude-opus-5-5 --effort medium`): plain model id, the effort in
 * `output_config.effort` (effort beta), adaptive thinking, system blocks with
 * prompt-cache markers. Never a suffixed model id.
 */
function claudeCodeBody(effort: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "claude-opus-5-5",
    max_tokens: 32000,
    stream: false,
    thinking: { type: "adaptive" },
    output_config: { effort },
    system: [
      { type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral" } },
    ],
    messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    metadata: { user_id: "synthetic-user" },
    ...extra,
  };
}

async function postClaudeCode(
  baseUrl: string,
  token: string,
  path: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": token,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "effort-2025-11-24,interleaved-thinking-2025-05-14",
    },
    body: JSON.stringify(body),
  });
}

describe("gateway model rewrites on real Claude Code traffic", () => {
  it("matches output_config.effort and serves the target effort", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { modelRewrites: EMBER_REWRITE, routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postClaudeCode(baseUrl, token, "/v1/messages", claudeCodeBody("medium"));
        expect(response.status).toBe(200);
        expect(response.headers.get("x-h2a-model-rewrite"))
          .toBe("claude-opus-5-5 -> muse-ember-1.0");
        expect(response.headers.get("x-sentropic-served"))
          .toBe("provider=muse; model=muse-ember-1.0; transport=muse");
      },
    );
    expect(seen).toEqual([{ modelId: "muse-ember-1.0", effort: "max", toolNames: [], stream: false }]);
  });

  it("falls through another output_config.effort rung to the owner default", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { modelRewrites: EMBER_REWRITE, routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postClaudeCode(baseUrl, token, "/v1/messages", claudeCodeBody("high"));
        expect(response.headers.get("x-h2a-model-rewrite"))
          .toBe("claude-opus-5-5 -> muse-ember-1.1");
        expect(response.status).not.toBe(200);
      },
    );
    expect(seen).toEqual([]);
  });

  it("never rewrites count_tokens, even for a matching body", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { modelRewrites: EMBER_REWRITE, routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postClaudeCode(
          baseUrl, token, "/v1/messages/count_tokens", claudeCodeBody("medium"),
        );
        expect(response.headers.get("x-h2a-model-rewrite")).toBeNull();
      },
    );
    expect(seen).toEqual([]);
  });

  it("logs models and efforts only, never the prompt or the bearer", async () => {
    const writes: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      writes.push(String(chunk));
      return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
    let token = "";
    try {
      await withGateway(
        { modelRewrites: EMBER_REWRITE, routePlanner: fakeMusePlanner([]), ownerScopeRef: "cli:test-owner" },
        async (baseUrl) => {
          token = await mintToken(baseUrl);
          const response = await postClaudeCode(baseUrl, token, "/v1/messages", claudeCodeBody("medium"));
          expect(response.status).toBe(200);
        },
      );
    } finally {
      spy.mockRestore();
    }
    const rewriteLines = writes.filter((line) => line.includes("model rewrite"));
    expect(rewriteLines).toEqual([
      "[gateway-host] model rewrite: claude-opus-5-5 -> muse-ember-1.0 (effort medium -> max)\n",
    ]);
    expect(token).not.toBe("");
    for (const line of writes) {
      expect(line).not.toContain(token);
      expect(line).not.toContain("ping");
    }
  });

  it("neither logs nor marks a rewrite for an unauthenticated request", async () => {
    const writes: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      writes.push(String(chunk));
      return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
    const seen: SeenBackendRequest[] = [];
    try {
      await withGateway(
        { modelRewrites: EMBER_REWRITE, routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
        async (baseUrl) => {
          const response = await postClaudeCode(
            baseUrl, "not-a-gateway-token", "/v1/messages",
            claudeCodeBody("medium", { model: "claude-opus-5-5-medium" }),
          );
          expect(response.status).toBe(401);
          expect(response.headers.get("x-h2a-model-rewrite")).toBeNull();
        },
      );
    } finally {
      spy.mockRestore();
    }
    expect(writes.filter((line) => line.includes("model rewrite"))).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("leaves /v1/chat/completions untouched, with and without reasoning_effort", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { modelRewrites: EMBER_REWRITE, routePlanner: fakeMusePlanner(seen), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        for (const body of [
          { model: "claude-opus-5-5", reasoning_effort: "medium", messages: [{ role: "user", content: "ping" }] },
          { model: "claude-opus-5-5-medium", messages: [{ role: "user", content: "ping" }] },
        ]) {
          const response = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
          });
          // The original Opus request reaches the planner, which has no
          // Opus account here: never served by the rewrite target.
          expect(response.status).not.toBe(200);
          expect(response.headers.get("x-h2a-model-rewrite")).toBeNull();
        }
      },
    );
    expect(seen).toEqual([]);
  });
});

describe("default Claude slot routing (owner 09/12, D2+D3)", () => {
  it("serves bare claude-opus-5-5 + output_config high on muse-ember-1.1 max with no configured rewrites", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { routePlanner: fakeMusePlanner(seen, ["muse-ember-1.1"]), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        // Real Claude Code shape: bare id, effort apart in output_config.
        const response = await postClaudeCode(baseUrl, token, "/v1/messages", claudeCodeBody("high"));
        expect(response.status).toBe(200);
        expect(response.headers.get("x-h2a-model-rewrite"))
          .toBe("claude-opus-5-5 -> muse-ember-1.1");
        expect(response.headers.get("x-sentropic-served"))
          .toBe("provider=muse; model=muse-ember-1.1; transport=muse");
        const body = (await response.json()) as { model?: string };
        expect(body.model).toBe("muse-ember-1.1");
        // Suffixed form lands on the same slot.
        const suffixed = await postMessages(baseUrl, token, {
          model: "claude-opus-5-5-high",
          max_tokens: 64,
          messages: [{ role: "user", content: "ping" }],
        });
        expect(suffixed.status).toBe(200);
        expect(suffixed.headers.get("x-h2a-model-rewrite"))
          .toBe("claude-opus-5-5-high -> muse-ember-1.1");
      },
    );
    expect(seen).toEqual([
      { modelId: "muse-ember-1.1", effort: "max", toolNames: [], stream: false },
      { modelId: "muse-ember-1.1", effort: "max", toolNames: [], stream: false },
    ]);
  });

  it("serves Opus high on the owner default with an unrelated rewrite configured", async () => {
    const seen: SeenBackendRequest[] = [];
    const unrelated: GatewayModelRewrite[] = [{
      match: { model: "claude-sonnet-5-5", effort: "medium" },
      target: { model: "muse-ember-1.0", effort: "max" },
    }];
    await withGateway(
      { modelRewrites: unrelated, routePlanner: fakeMusePlanner(seen, ["muse-ember-1.1"]), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postClaudeCode(baseUrl, token, "/v1/messages", claudeCodeBody("high"));
        expect(response.status).toBe(200);
        expect(response.headers.get("x-h2a-model-rewrite"))
          .toBe("claude-opus-5-5 -> muse-ember-1.1");
        expect(response.headers.get("x-sentropic-served"))
          .toBe("provider=muse; model=muse-ember-1.1; transport=muse");
        const body = (await response.json()) as { model?: string };
        expect(body.model).toBe("muse-ember-1.1");
      },
    );
    expect(seen).toEqual([{ modelId: "muse-ember-1.1", effort: "max", toolNames: [], stream: false }]);
  });

  it("leaves bare claude-opus-5-5 at other efforts on the mesh planner (no default rewrite)", async () => {
    const seen: SeenBackendRequest[] = [];
    await withGateway(
      { routePlanner: fakeMusePlanner(seen, ["muse-ember-1.1"]), ownerScopeRef: "cli:test-owner" },
      async (baseUrl) => {
        const token = await mintToken(baseUrl);
        const response = await postClaudeCode(baseUrl, token, "/v1/messages", claudeCodeBody("medium"));
        expect(response.headers.get("x-h2a-model-rewrite")).toBeNull();
        expect(response.status).not.toBe(200);
      },
    );
    expect(seen).toEqual([]);
  });
});

describe("model rewrite effort carriers and config guards", () => {
  it("reads output_config.effort first and rewrites it to the target effort", () => {
    const body = claudeCodeBody("medium");
    const matched = matchModelRewrite(EMBER_REWRITE, body);
    expect(matched?.entry).toEqual(EMBER_REWRITE[0]);
    expect(matched?.requestedEffort).toBe("medium");
    expect(matchModelRewrite(EMBER_REWRITE, claudeCodeBody("high"))).toBeUndefined();
    const rewritten = applyModelRewrite(body, EMBER_REWRITE[0]!);
    expect(rewritten.model).toBe("muse-ember-1.0");
    expect(rewritten.output_config).toEqual({ effort: "max" });
    expect(rewritten.reasoning).toEqual({ effort: "max" });
    expect(rewritten.thinking).toEqual({ type: "adaptive" });
  });

  it("refuses a non-array modelRewrites, naming the field", async () => {
    expect(() => validateModelRewrites({ match: {} } as never))
      .toThrow(/modelRewrites: expected an array/);
    expect(() => validateModelRewrites("claude-opus-5-5" as never))
      .toThrow(/modelRewrites: expected an array/);
    await expect(createLocalGatewayApp({
      modelRewrites: { match: { model: "claude-opus-5-5" } } as never,
      routePlanner: fakeMusePlanner([]),
      ownerScopeRef: "cli:test-owner",
    })).rejects.toThrow(/modelRewrites: expected an array/);
  });

  it("refuses a suffixed target or match that contradicts its effort", () => {
    expect(() => validateModelRewrites([{
      match: { model: "claude-opus-5-5" },
      target: { model: "gemini-4-argon-medium", effort: "high" },
    }])).toThrow(/modelRewrites\[0\].*gemini-4-argon-medium.*contradicts/);
    expect(() => validateModelRewrites([{
      match: { model: "claude-opus-5-5-medium", effort: "high" },
      target: { model: "muse-ember-1.0", effort: "max" },
    }])).toThrow(/modelRewrites\[0\].*claude-opus-5-5-medium.*contradicts/);
  });

  it("detects suffix/effort duplicates as the same match", () => {
    expect(() => validateModelRewrites([
      { match: { model: "claude-opus-5-5-medium" }, target: { model: "muse-ember-1.0", effort: "max" } },
      { match: { model: "claude-opus-5-5", effort: "medium" }, target: { model: "muse-ember-1.0", effort: "max" } },
    ])).toThrow(/modelRewrites\[1\].*duplicate/);
  });

  it("expresses the owner gateway direction (Opus -> Argon high, Fable -> Carbon high)", () => {
    const ownerDirection: GatewayModelRewrite[] = [
      { match: { model: "claude-opus-5-5" }, target: { model: "gemini-4-argon-high", effort: "high" } },
      { match: { model: "claude-fable-5-2" }, target: { model: "gemini-4-carbon", effort: "high" } },
    ];
    expect(validateModelRewrites(ownerDirection)).toEqual(ownerDirection);
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      const opus = matchModelRewrite(ownerDirection, claudeCodeBody(effort));
      expect(opus?.entry.target).toEqual({ model: "gemini-4-argon-high", effort: "high" });
    }
    const fable = matchModelRewrite(ownerDirection, { ...claudeCodeBody("max"), model: "claude-fable-5-2" });
    expect(fable?.entry.target).toEqual({ model: "gemini-4-carbon", effort: "high" });
  });

  it("validates 0.38.15 catalog rewrite targets (Neon xhigh, Hydrogen, GPT-6.2 Astra, GPT-6.1 Terra)", () => {
    const rewrites0384: GatewayModelRewrite[] = [
      { match: { model: "claude-opus-5-5", effort: "xhigh" }, target: { model: "gemini-4-neon-xhigh", effort: "xhigh" } },
      { match: { model: "claude-sonnet-5-5", effort: "medium" }, target: { model: "gemini-4-hydrogen-medium", effort: "medium" } },
      { match: { model: "claude-fable-5-2", effort: "max" }, target: { model: "gpt-6.2-astra", effort: "max" } },
      { match: { model: "claude-haiku-5-5", effort: "low" }, target: { model: "gpt-6.1-terra", effort: "low" } },
    ];
    expect(validateModelRewrites(rewrites0384)).toEqual(rewrites0384);
    expect(() => validateModelRewrites([{
      match: { model: "claude-opus-5-5" },
      target: { model: "gemini-4-neon-xhigh", effort: "high" },
    }])).toThrow(/modelRewrites\[0\].*gemini-4-neon-xhigh.*contradicts/);
  });
});

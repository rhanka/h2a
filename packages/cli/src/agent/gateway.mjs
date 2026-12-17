import { stripVTControlCharacters } from "node:util";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

export class PromptError extends Error {}
const restart = "A running local gateway is required. Install h2a if missing, run `h2a llm-mesh start` and retry.";
const validId = (id) => typeof id === "string" && id.trim() && !/[\x00-\x1f\x7f]/.test(id);

export async function readBounded(stream, limit) {
  const chunks = [];
  for await (const chunk of stream) {
    limit -= Buffer.byteLength(chunk);
    if (limit < 0) throw new PromptError("Input exceeds byte limit");
    chunks.push(Buffer.from(chunk));
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch { return null; }
}

export async function gatewayTurn({ prompt, history = [], clientSessionId, model, home, env, signal, onModel, fetchImpl = fetch }) {
  const { baseUrl, pid } = readJson(join(home, ".sentropic", "llm-mesh-token.json")) ?? {};
  if (!Number.isSafeInteger(pid) || pid < 1 || typeof baseUrl !== "string" ||
      !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/?$/.test(baseUrl)) {
    throw new PromptError(`Missing or invalid llm-mesh metadata. ${restart}`);
  }
  // The daemon advertises localhost but binds IPv4 loopback. Avoid DNS.
  const origin = baseUrl.replace("localhost", "127.0.0.1").replace(/\/$/, "");
  let token;
  async function request(path, body, expected = 200) {
    const headers = { "content-type": "application/json" };
    if (token) headers["x-api-key"] = token;
    const timeout = AbortSignal.timeout(path === "/v1/messages" ? 60_000 : 5_000);
    try {
      const response = await fetchImpl(origin + path, {
        method: body ? "POST" : "GET", headers, body: JSON.stringify(body),
        signal: AbortSignal.any([signal, timeout]), redirect: "error",
      });
      if (response.status !== expected) {
        await response.body?.cancel();
        if (path === "/v1/messages") throw new PromptError(`Gateway refused model "${model}" (HTTP ${response.status})`);
        throw new PromptError(`Gateway refused ${path} (HTTP ${response.status}). ${restart}`);
      }
      const data = JSON.parse(await readBounded(response.body, 1024 * 1024));
      if (path === "/readyz" && (data?.ready !== true || response.headers.get("x-h2a-gateway-pid") !== String(pid))) {
        throw new PromptError(`Stale or unready gateway. ${restart}`);
      }
      return data;
    } catch (err) {
      if (err instanceof PromptError) throw err;
      throw new PromptError(`Gateway ${path} ${timeout.aborted ? "timed out" : "failed or returned invalid JSON"}. ${restart}`);
    }
  }

  await request("/readyz");
  const sessionId = randomUUID();
  const session = await request("/v1/session", {
    sessionId, clientSessionId: clientSessionId ?? sessionId, workspaceId: realpathSync(process.cwd()),
  }, 201);
  token = session?.gatewayToken;
  if (!validId(token)) throw new PromptError(`Invalid gateway session. ${restart}`);

  const config = join(env.XDG_CONFIG_HOME || join(home, ".config"), "sentropic", "stp", "config.json");
  model ||= env.STP_MODEL?.trim();
  if (!model) {
    const fallback = readJson(config)?.defaultModel;
    if (validId(fallback)) model = fallback.trim();
  }
  if (!model) {
    const catalog = await request("/v1/models");
    model = Array.isArray(catalog?.data) && catalog.data.find((m) => validId(m?.id))?.id;
    if (!model) throw new PromptError("No models. Run `h2a llm-mesh account enroll <provider>`, then `h2a llm-mesh start`.");
  }
  if (!validId(model) || model.includes(token)) throw new PromptError("Invalid model ID");
  onModel(model);
  const reply = await request("/v1/messages", {
    model, max_tokens: 1024, stream: false, messages: [...history, { role: "user", content: prompt }],
  });
  if (reply?.stop_reason === "refusal") throw new PromptError("Model refused the request");
  if (reply?.type !== "message" || reply.role !== "assistant" || reply.stop_reason !== "end_turn" ||
      !Array.isArray(reply.content) || reply.content.some((b) => b?.type !== "text" || typeof b.text !== "string")) {
    throw new PromptError("Incomplete or invalid gateway answer");
  }
  const answer = stripVTControlCharacters(reply.content.map((b) => b.text).join(""))
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  if (!answer.trim()) throw new PromptError("Incomplete gateway answer");
  return answer.replaceAll(token, "[REDACTED]");
}

import { EventSourceParserStream } from "eventsource-parser/stream";
import { isExpired, readAuth } from "./auth-token.js";
import { assertDeclaredResourceServer, configAuthScope, resolvePublishConfig } from "./publish-config.js";
import { readBinding, resolveLocalWorkspaceId } from "./workspace-binding.js";
import { sessionTurnPaths, sessionTurnPayloadDigest, type SessionTurnAddress, type SessionTurnEvent, type SessionTurnReceipt, type SessionTurnRefusal, type SessionTurnResume, type SessionTurnSubmit } from "./session-turn-wire.js";

export class SessionChatError extends Error {
  constructor(readonly code: number | "unavailable" | "generation", message: string) { super(message); }
}
// The mesh persists the generation that owns a turn and transfers it only explicitly: a refusal ends that generation here.
const generationRefused = (generationId: string) =>
  new SessionChatError("generation", `Generation ${generationId} refused · reattach the session`);

export function sessionChatTransport(server: string, credential: () => string | undefined, post = fetch) {
  async function request(operation: keyof typeof sessionTurnPaths, body: object, signal = AbortSignal.timeout(10_000)) {
    const token = credential();
    if (!token) throw new SessionChatError(401, "Sentropic sign-in required");
    return post(`${server}/api/v1/auth${sessionTurnPaths[operation]}`, {
      method: "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  async function refuse(res: Response, action: string, sent: string): Promise<never> {
    const body = res.ok ? null : await res.json().catch(() => null) as SessionTurnRefusal | null;
    await res.body?.cancel().catch(() => {});
    if (body?.error === "session_turn_authority_refused" || (body?.generationId ?? sent) !== sent) throw generationRefused(sent);
    throw new SessionChatError(res.status, `${action} (HTTP ${res.status})`);
  }
  return {
    async probe() {
      const res = await request("submit", {});
      // v1 validates the body after checking that the session turn port is mounted.
      if (res.status === 400 && (await res.json().catch(() => null))?.error === "invalid_session_turn") return;
      throw new SessionChatError("unavailable", `Session chat unavailable (HTTP ${res.status})`);
    },
    async submit(address: SessionTurnAddress, task: string): Promise<SessionTurnReceipt> {
      const body: SessionTurnSubmit = { ...address, task, payloadDigest: sessionTurnPayloadDigest(task) };
      const res = await request("submit", body);
      if (!res.ok) return refuse(res, "Submit refused", address.generationId);
      const receipt = await res.json() as SessionTurnReceipt | null;
      if (receipt?.turnId !== address.turnId || typeof receipt.streamRef !== "string") throw new Error("Invalid turn acknowledgement");
      if ((receipt.generationId ?? address.generationId) !== address.generationId) throw generationRefused(address.generationId);
      return receipt;
    },
    async stream(body: SessionTurnResume, signal: AbortSignal, receive: (event: SessionTurnEvent) => void) {
      const res = await request("stream", body, signal);
      if (!res.ok || !res.body || res.headers.get("content-type")?.split(";")[0] !== "text/event-stream") {
        return refuse(res, "Stream unavailable", body.generationId);
      }
      const reader = res.body.pipeThrough(new TextDecoderStream())
        .pipeThrough(new EventSourceParserStream({ maxBufferSize: 1024 * 1024 })).getReader();
      let cursor = body.afterSequence;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return "disconnected";
          const event = JSON.parse(value.data) as SessionTurnEvent;
          if (event.turnId !== body.turnId || !Number.isSafeInteger(event.sequence) || value.id !== String(event.sequence)) {
            throw new Error("Invalid session turn event");
          }
          if (event.sequence <= cursor) continue;
          if (event.sequence !== cursor + 1) return "gap";
          cursor = event.sequence;
          receive(event);
          if (event.type === "terminal") return "terminal";
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    },
    async cancel(address: SessionTurnAddress) {
      const res = await request("cancel", address);
      if (res.status !== 204) return refuse(res, "Cancel refused", address.generationId);
    },
  };
}

/** A station on another host reattaches to a turn it did not submit, from the last sequence it was handed. */
export function sessionTurnReattach(env: NodeJS.ProcessEnv) {
  const { H2A_SENTROPIC_TURN_ID: turnId, H2A_SENTROPIC_TURN_AFTER_SEQUENCE: after = "0" } = env;
  return turnId ? { turnId, afterSequence: /^\d{1,15}$/.test(after) ? Number(after) : 0 } : undefined;
}

export function stationSessionChat(cwd: string | undefined, env: NodeJS.ProcessEnv) {
  const { H2A_SENTROPIC_TURN_SESSION_ID: sessionId, H2A_SENTROPIC_TURN_GENERATION_ID: generationId } = env;
  if (!sessionId || !generationId) throw new SessionChatError("unavailable", "An attached mesh session and generation are required");
  const config = resolvePublishConfig(env);
  assertDeclaredResourceServer(config);
  const scope = configAuthScope(config);
  const local = cwd && resolveLocalWorkspaceId(cwd);
  const binding = local && readBinding(scope, local, config.stateDir);
  if (!binding) throw new SessionChatError("unavailable", "The selected workspace has no Sentropic binding");
  const transport = sessionChatTransport(config.server, () => {
    const token = readAuth(configAuthScope(config, binding.subject), config.stateDir);
    if (token && !isExpired(token)) return token.accessToken;
  });
  const reattach = sessionTurnReattach(env);
  return { transport, address: { sessionId, generationId, workspaceId: binding.workspaceId }, ...(reattach && { reattach }) };
}

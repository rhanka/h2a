// Session turn v1.1 digest and conformance fixture from Sentropic f1c5282b09df94d456eacbbb4f1b1723121e9e7d.
import { createHash } from "node:crypto";
import { resolveSessionCredential, type SessionCredentialConfig, type SessionTurnCaller } from "./session-credential.js";

export type { SessionCredentialConfig, SessionTurnCaller } from "./session-credential.js";

export const sessionTurnPaths = {
  submit: "/session/turn/v1/submit",
  stream: "/session/turn/v1/stream",
  cancel: "/session/turn/v1/cancel",
} as const;

export interface SessionTurnAddress {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly generationId: string;
  readonly turnId: string;
}

export type SessionTurnSubmit = SessionTurnAddress & { readonly task: string; readonly payloadDigest: string };
export type SessionTurnResume = SessionTurnAddress & { readonly afterSequence: number };
// TODO: v1 is kept until sentropic `.tmp/simple-loop/lot1/WIRE-CONTRACT-DELTA.md` exists; apply its delta and SHA here
// and to the fixture. Until then the owning generation (sentropic #1125 review) is optional on receipts and refusals.
export type SessionTurnReceipt = { readonly turnId: string; readonly streamRef: string; readonly generationId?: string };
export type SessionTurnRefusal = { readonly error?: string; readonly generationId?: string };
export type SessionTurnTerminal = "final" | "cancelled" | "exhausted" | "failed";

export interface SessionTurnMeter {
  readonly elapsedMs: number;
  readonly contextTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedSpendMicros: number;
  readonly remainingBudgetMicros: number;
}

export type SessionTurnEvent = {
  readonly turnId: string;
  readonly sequence: number;
  readonly meter: SessionTurnMeter;
} & ({ readonly type: "output"; readonly data: unknown } |
     { readonly type: "terminal"; readonly reason: SessionTurnTerminal; readonly code?: string });

export const sessionTurnPayloadDigest = (task: string): string =>
  createHash("sha256").update(task, "utf8").digest("hex");

export function postSessionTurn(
  post: typeof fetch,
  destination: string,
  operation: keyof typeof sessionTurnPaths,
  token: string,
  body: string,
  redirect: "error" | "manual",
  signal: AbortSignal = AbortSignal.timeout(10_000),
) {
  return post(`${destination}/api/v1/auth${sessionTurnPaths[operation]}`, {
    method: "POST", redirect, signal, body,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
}

export class SessionTurnSubmitError extends Error {
  constructor(readonly code: number | "uncertain" | "receipt", message: string) {
    super(message);
  }
}

export interface SessionTurnSubmitOptions {
  readonly configuration?: SessionCredentialConfig | undefined;
  readonly caller: SessionTurnCaller | undefined;
  readonly destination: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
}

export function isSessionTurnRedirect(response: Response): boolean {
  return response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

export async function submitSessionTurn(
  { sessionId, workspaceId, generationId, turnId }: SessionTurnAddress,
  task: string,
  options: SessionTurnSubmitOptions,
): Promise<SessionTurnReceipt> {
  const { destination, token } = resolveSessionCredential(
    options.configuration, options.caller, options.destination, workspaceId, options.env ?? process.env,
  );
  const submit: SessionTurnSubmit = {
    sessionId, workspaceId, generationId, turnId, task, payloadDigest: sessionTurnPayloadDigest(task),
  };
  const body = JSON.stringify(submit);
  const post = options.fetch ?? fetch;
  async function attempt() {
    let response: Response;
    try {
      response = await postSessionTurn(post, destination, "submit", token, body, "manual");
    } catch {
      return undefined;
    }
    if (isSessionTurnRedirect(response)) {
      await response.body?.cancel().catch(() => {});
      throw new SessionTurnSubmitError(response.status, "Session turn submit redirect refused");
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new SessionTurnSubmitError(response.status, `Session turn submit refused (HTTP ${response.status})`);
    }
    const reader = response.body?.getReader();
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    for (let size = 0;;) {
      const next = await reader.read().catch(() => null);
      if (next === null) return undefined; // transport failure mid-body: the caller retries
      if (next.done) return Buffer.concat(chunks).toString("utf8");
      if ((size += next.value.byteLength) > 64 * 1024) { // the deadline bounds time, never bytes
        await reader.cancel().catch(() => {});
        throw new SessionTurnSubmitError("receipt", "Session turn acknowledgement exceeds 64 KiB");
      }
      chunks.push(next.value);
    }
  }

  // The server may have claimed the turn before the response was lost.
  const acknowledgement = await attempt() ?? await attempt();
  if (acknowledgement === undefined) {
    throw new SessionTurnSubmitError("uncertain", "Session turn submit acknowledgement was lost");
  }
  let receipt: SessionTurnReceipt | null;
  try {
    receipt = JSON.parse(acknowledgement) as SessionTurnReceipt | null;
  } catch {
    throw new SessionTurnSubmitError("receipt", "Invalid session turn acknowledgement");
  }
  if (receipt?.turnId !== turnId || typeof receipt.streamRef !== "string" || !receipt.streamRef.trim()) {
    throw new SessionTurnSubmitError("receipt", "Invalid session turn acknowledgement");
  }
  return { turnId, streamRef: receipt.streamRef };
}

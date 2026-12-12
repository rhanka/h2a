import { createParser, type EventSourceMessage } from "eventsource-parser";
import { resolveSessionCredential } from "./session-credential.js";
import { isSessionTurnRedirect, postSessionTurn, type SessionTurnEvent, type SessionTurnMeter,
  type SessionTurnResume, type SessionTurnSubmitOptions } from "./session-turn-wire.js";

export type SessionTurnStreamOptions = SessionTurnSubmitOptions & { readonly signal?: AbortSignal };
export type SessionTurnStreamResult = { readonly cursor: number } & (
  | { readonly status: "terminal"; readonly terminal: Extract<SessionTurnEvent, { type: "terminal" }> }
  | { readonly status: "disconnected" | "gap" | "invalid-event" }
);

export class SessionTurnStreamError extends Error {
  constructor(readonly code: number | "cursor" | "content-type", message: string) { super(message); }
}

// Bound raw bytes before decoding or parsing, including fields the SSE parser discards.
async function* readFrames(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const LF = 10, CR = 13;
  const frame = new Uint8Array(64 * 1024);
  let size = 0, lineHasData = false, afterCR = false, boundary = false;
  for (;;) {
    const next = await reader.read().catch(() => null);
    if (!next || next.done) {
      if (next && boundary) yield frame.subarray(0, size);
      return;
    }
    for (const byte of next.value) {
      // A blank line ending in CR may still have a trailing LF in the next chunk.
      if (boundary && byte !== LF) {
        yield frame.subarray(0, size);
        size = 0;
        boundary = false;
      }
      if (size === frame.length) { yield null; return; }
      frame[size++] = byte;
      if (byte !== CR && byte !== LF) lineHasData = true;
      else if (byte === CR || !afterCR) {
        boundary = !lineHasData;
        lineHasData = false;
      }
      afterCR = byte === CR;
      if (boundary && !afterCR) {
        yield frame.subarray(0, size);
        size = 0;
        boundary = false;
      }
    }
  }
}

const meterFields = ["elapsedMs", "contextTokens", "inputTokens", "outputTokens", "estimatedSpendMicros",
  "remainingBudgetMicros"] as const satisfies readonly (keyof SessionTurnMeter)[];

function readTurnEvent(message: EventSourceMessage, turnId: string): SessionTurnEvent | undefined {
  const event = JSON.parse(message.data) as SessionTurnEvent | null;
  if (!event || event.turnId !== turnId || !Number.isSafeInteger(event.sequence) || event.sequence < 1 ||
      message.id !== String(event.sequence) ||
      !meterFields.every(field => Number.isFinite(event.meter?.[field]))) return;
  if (event.type === "output" && "data" in event) return event;
  if (event.type === "terminal" && ["final", "cancelled", "exhausted", "failed"].includes(event.reason) &&
      (event.code === undefined || (event.reason === "exhausted" && typeof event.code === "string"))) return event;
}

export async function streamSessionTurn(
  { sessionId, workspaceId, generationId, turnId, afterSequence }: SessionTurnResume,
  deliver: (event: SessionTurnEvent) => void | Promise<void>,
  options: SessionTurnStreamOptions,
): Promise<SessionTurnStreamResult> {
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw new SessionTurnStreamError("cursor", "Invalid session turn cursor");
  }
  const { destination, token } = resolveSessionCredential(
    options.configuration, options.caller, options.destination, workspaceId, options.env ?? process.env,
  );
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const body = JSON.stringify({ sessionId, workspaceId, generationId, turnId, afterSequence });
  const response = await postSessionTurn(options.fetch ?? fetch, destination, "stream", token, body, "manual", signal);
  if (isSessionTurnRedirect(response) || response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new SessionTurnStreamError(response.status, `Session turn stream refused (HTTP ${response.status})`);
  }
  if (!response.body || response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "text/event-stream") {
    await response.body?.cancel().catch(() => {});
    throw new SessionTurnStreamError("content-type", "Invalid session turn stream content type or body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let cursor = afterSequence;
  let message: EventSourceMessage | undefined;
  const parser = createParser({ onEvent: value => { message = value; } });
  try {
    for await (const frame of readFrames(reader)) {
      signal.throwIfAborted();
      if (!frame) return { status: "invalid-event", cursor };
      let event: SessionTurnEvent | undefined;
      try {
        message = undefined;
        parser.feed(decoder.decode(frame).replace(/\r\n?/g, "\n"));
        if (!message) continue; // SSE comments and other frames without data.
        event = readTurnEvent(message, turnId);
      } catch {
        return { status: "invalid-event", cursor };
      }
      if (!event) return { status: "invalid-event", cursor };
      const { sequence } = event;
      if (sequence <= cursor) continue;
      if (sequence !== cursor + 1) return { status: "gap", cursor };
      await deliver(event);
      cursor = sequence;
      if (event.type === "terminal") return { status: "terminal", cursor, terminal: event };
    }
    signal.throwIfAborted();
    return { status: "disconnected", cursor };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

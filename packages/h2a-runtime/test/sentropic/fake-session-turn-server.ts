import { createHash } from "node:crypto";
import fixture from "../../src/sentropic/fixtures/session-turn.json" with { type: "json" };

export const fakeTurnOrigin = "https://mesh.example";
export const fakeTurnToken = "fixture-bearer";

const stream = fixture.stream;
type Terminal = (typeof stream.response.events)[number] & { code?: string };
const toolResult = {
  name: "bash", tool_call_id: "fixture-call",
  result: { call: { id: "fixture-call", command: "printf 'café 🧪'", timeoutMs: 100 },
    stdout: "café 🧪", stderr: "", exitCode: 0, truncated: false },
};
const toolMeter = { elapsedMs: 20, contextTokens: 80, inputTokens: 80, outputTokens: 4,
  estimatedSpendMicros: 1, remainingBudgetMicros: 999 };
const encode = new TextEncoder();

export function fakeSessionTurnServer({
  loseAcknowledgement = false, generationId = fixture.cli.request.body.generationId,
  splitUtf8 = false, splitFraming = false, repeatFrame = false, malformedFrame = false, lineEnding = "\r\n",
  terminal = stream.response.events[0]!,
}: { loseAcknowledgement?: boolean; generationId?: string; splitUtf8?: boolean; splitFraming?: boolean;
     repeatFrame?: boolean; malformedFrame?: boolean; lineEnding?: "\r\n" | "\r"; terminal?: Terminal } = {}) {
  const { request, response } = fixture.cli;
  const claims = new Map<string, {
    generationId: string;
    payloadDigest: string;
    receipt: typeof response.body;
    journal: Array<Terminal | { turnId: string; sequence: number; type: "output"; data: typeof toolResult; meter: Terminal["meter"] }>;
  }>();
  const requests: string[] = [];
  const streamRequests: string[] = [];
  const readers = new Set<() => void>();
  let released = false;
  const tail = (turnId: string) => ({ ...terminal, turnId });

  function read(incoming: Request, claim: NonNullable<ReturnType<typeof claims.get>>, cursor: number) {
    let stop: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        function emit(frame: string) {
          const bytes = encode.encode(frame);
          const cuts = splitFraming ? [2, bytes.length - 1] : [];
          const accent = bytes.indexOf(0xc3);
          if (splitUtf8 && accent >= 0) cuts.push(accent + 1);
          let start = 0;
          for (const end of [...cuts, bytes.length].sort((a, b) => a - b)) {
            controller.enqueue(bytes.slice(start, end));
            start = end;
          }
        }
        function close() { stop(); controller.close(); }
        function flush() {
          for (const event of claim.journal) {
            if (event.sequence <= cursor) continue;
            const data = malformedFrame && event.type === "terminal" ? "{" : JSON.stringify(event);
            const frame = [`id: ${event.sequence}`, `data: ${data}`, "", ""].join(lineEnding);
            emit(frame);
            if (repeatFrame && event.sequence === 1) emit(frame);
            cursor = event.sequence;
          }
          if (released) close();
        }
        stop = () => { readers.delete(flush); incoming.signal.removeEventListener("abort", close); };
        if (incoming.signal.aborted) return close();
        readers.add(flush);
        incoming.signal.addEventListener("abort", close, { once: true });
        flush();
      },
      cancel() { stop(); },
    });
    return new Response(body, { status: stream.response.status, headers: { "Content-Type": stream.response.contentType } });
  }

  const post: typeof fetch = async (input, init) => {
    const incoming = new Request(input, init);
    const isStream = incoming.url === fakeTurnOrigin + stream.request.path;
    const expected = isStream ? stream.request : request;
    if (incoming.url !== fakeTurnOrigin + expected.path || incoming.method !== expected.method) {
      return new Response(null, { status: 404 });
    }
    const raw = await incoming.text();
    (isStream ? streamRequests : requests).push(raw);
    const body = await new Response(raw).json().catch(() => null) as (typeof request.body & typeof stream.request.body) | null;
    if (!body || Object.keys(body).length !== Object.keys(expected.body).length ||
        !Object.keys(expected.body).every(key => key === "afterSequence"
          ? Number.isSafeInteger(body.afterSequence) && body.afterSequence >= 0
          : typeof body[key as keyof typeof body] === "string" && body[key as keyof typeof body])) {
      return Response.json({ error: "invalid_session_turn" }, { status: 400 });
    }
    if (incoming.headers.get("authorization") !== `Bearer ${fakeTurnToken}` ||
        body.sessionId !== request.body.sessionId || body.workspaceId !== request.body.workspaceId ||
        body.generationId !== generationId) {
      return Response.json({ error: "session_turn_authority_refused" }, { status: 403 });
    }
    const key = JSON.stringify(["fixture-tenant", body.workspaceId, body.sessionId, body.turnId]);
    const claim = claims.get(key);
    if (isStream) return claim?.generationId === body.generationId ? read(incoming, claim, body.afterSequence)
      : Response.json({ error: "session_turn_authority_refused" }, { status: 403 });
    const digest = createHash("sha256").update(Buffer.from(body.task, "utf8")).digest("hex");
    if (body.payloadDigest !== digest) {
      return Response.json({ error: "session_turn_payload_mismatch" }, { status: 400 });
    }
    if (claim) {
      if (claim.payloadDigest !== digest || claim.generationId !== body.generationId) {
        return Response.json({ error: "session_turn_conflict" }, { status: 409 });
      }
      return Response.json(claim.receipt, { status: response.status });
    }

    const receipt = { ...response.body, turnId: body.turnId };
    const entry = { turnId: body.turnId, sequence: 1, type: "output" as const, data: toolResult, meter: toolMeter };
    claims.set(key, { generationId: body.generationId, payloadDigest: digest, receipt,
      journal: released ? [entry, tail(body.turnId)] : [entry] });
    if (loseAcknowledgement) {
      loseAcknowledgement = false;
      throw new TypeError("Synthetic disconnect after claim");
    }
    return Response.json(receipt, { status: response.status });
  };
  return {
    fetch: post, requests, streamRequests, get executions() { return claims.size; },
    releaseTerminal() {
      if (released) return;
      released = true;
      for (const claim of claims.values()) claim.journal.push(tail(claim.receipt.turnId));
      for (const flush of readers) flush();
    },
  };
}

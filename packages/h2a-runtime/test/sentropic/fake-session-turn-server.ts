import { createHash } from "node:crypto";
import fixture from "../../src/sentropic/fixtures/session-turn.json" with { type: "json" };

export const fakeTurnOrigin = "https://mesh.example";
export const fakeTurnToken = "fixture-bearer";

export function fakeSessionTurnServer({ loseAcknowledgement = false, generationId = fixture.cli.request.body.generationId } = {}) {
  const { request, response } = fixture.cli;
  const claims = new Map<string, {
    generationId: string;
    payloadDigest: string;
    receipt: typeof response.body;
  }>();
  const requests: string[] = [];

  const post: typeof fetch = async (input, init) => {
    const incoming = new Request(input, init);
    if (incoming.url !== fakeTurnOrigin + request.path || incoming.method !== request.method) {
      return new Response(null, { status: 404 });
    }
    const raw = await incoming.text();
    requests.push(raw);
    const body = await new Response(raw).json().catch(() => null) as typeof request.body | null;
    if (!body || Object.keys(body).length !== Object.keys(request.body).length ||
        !Object.keys(request.body).every(key => typeof body[key as keyof typeof body] === "string" && body[key as keyof typeof body])) {
      return Response.json({ error: "invalid_session_turn" }, { status: 400 });
    }
    if (incoming.headers.get("authorization") !== `Bearer ${fakeTurnToken}` ||
        body.sessionId !== request.body.sessionId || body.workspaceId !== request.body.workspaceId ||
        body.generationId !== generationId) {
      return Response.json({ error: "session_turn_authority_refused" }, { status: 403 });
    }
    const digest = createHash("sha256").update(Buffer.from(body.task, "utf8")).digest("hex");
    if (body.payloadDigest !== digest) {
      return Response.json({ error: "session_turn_payload_mismatch" }, { status: 400 });
    }
    const key = JSON.stringify(["fixture-tenant", body.workspaceId, body.sessionId, body.turnId]);
    const claim = claims.get(key);
    if (claim) {
      if (claim.payloadDigest !== digest || claim.generationId !== body.generationId) {
        return Response.json({ error: "session_turn_conflict" }, { status: 409 });
      }
      return Response.json(claim.receipt, { status: response.status });
    }

    const receipt = { ...response.body, turnId: body.turnId };
    claims.set(key, { generationId: body.generationId, payloadDigest: digest, receipt });
    if (loseAcknowledgement) {
      loseAcknowledgement = false;
      throw new TypeError("Synthetic disconnect after claim");
    }
    return Response.json(receipt, { status: response.status });
  };
  return { fetch: post, requests, get executions() { return claims.size; } };
}

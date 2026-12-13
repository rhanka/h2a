import { expect, test, vi } from "vitest";
import { fakeSessionTurnServer, fakeTurnOrigin, fakeTurnToken } from "../../test/sentropic/fake-session-turn-server.js";
import fixture from "./fixtures/session-turn.json" with { type: "json" };
import { sessionTurnPayloadDigest, streamSessionTurn, submitSessionTurn } from "./session-turn.js";

// The 64 KiB acknowledgement cap of the wire module, pinned by the regression
// below: a response without Content-Length must not be buffered in full.
const acknowledgementLimit = 64 * 1024;

const { body, method, path } = fixture.cli.request;
const { task, payloadDigest, ...address } = body;
const caller = { tenantId: "fixture-tenant", principalId: "fixture-principal" };
const configuration = {
  destination: fakeTurnOrigin,
  issuer: "https://identity.example",
  resource: `${fakeTurnOrigin}/api/v1/auth/session/turn/v1`,
  caller,
  workspaceId: address.workspaceId,
  tokenEnv: "FIXTURE_SESSION_BEARER",
};
const options = { configuration, caller, destination: fakeTurnOrigin, env: { [configuration.tokenEnv]: fakeTurnToken } };

test("sends the fixture submit request with the digest of the original UTF-8 task", async () => {
  const server = fakeSessionTurnServer();
  const post = vi.fn(server.fetch);
  await expect(submitSessionTurn(address, task, { ...options, fetch: post })).resolves.toEqual(fixture.cli.response.body);
  expect(post).toHaveBeenCalledExactlyOnceWith(fakeTurnOrigin + path, expect.objectContaining({
    method,
    headers: { Authorization: `Bearer ${fakeTurnToken}`, "Content-Type": "application/json" },
  }));
  expect(JSON.parse(server.requests[0]!)).toEqual(body);
  expect(sessionTurnPayloadDigest(task)).toBe(payloadDigest);
  expect(sessionTurnPayloadDigest("  café e\u0301 🧪\r\n"))
    .toBe("1159a8880f0da4e7591e833579295b98f9888401c7d738371900922c1b5c2ebc");
});

test("retries a lost acknowledgement with the same bytes and runs the claim once", async () => {
  const server = fakeSessionTurnServer({ loseAcknowledgement: true });
  const submit = () => submitSessionTurn(address, task, { ...options, fetch: server.fetch });
  const receipt = await submit();
  expect(receipt).toEqual(fixture.cli.response.body);
  expect(server.requests).toEqual([JSON.stringify(body), JSON.stringify(body)]);
  await expect(submit()).resolves.toEqual(receipt);
  expect(server.executions).toBe(1);
});

test("refuses an oversized acknowledgement without Content-Length, cancels the read and never retries", async () => {
  const oversized = new TextEncoder().encode(JSON.stringify({
    ...fixture.cli.response.body,
    padding: "x".repeat(1024 * 1024),
  }));
  expect(oversized.byteLength).toBeGreaterThan(acknowledgementLimit);
  const cancel = vi.fn<(reason?: unknown) => void>();
  let delivered = 0;
  let contentLength: string | null | undefined;
  const post = vi.fn<typeof fetch>(async () => {
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= oversized.byteLength) return controller.close();
        const chunk = oversized.slice(offset, offset + 8192);
        offset += chunk.byteLength;
        delivered += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel,
    });
    const response = new Response(stream, { status: 200 });
    contentLength = response.headers.get("content-length");
    return response;
  });
  await expect(submitSessionTurn(address, task, { ...options, fetch: post }))
    .rejects.toMatchObject({ code: "receipt" });
  expect(contentLength).toBeNull();
  expect(post).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(delivered).toBeLessThan(oversized.byteLength);
});

test("surfaces a changed task as a conflict without replacing or retrying the turn", async () => {
  const server = fakeSessionTurnServer();
  const bound = { ...options, fetch: server.fetch };
  await submitSessionTurn(address, task, bound);
  await expect(submitSessionTurn(address, "Changed task", bound)).rejects.toMatchObject({ code: 409 });
  expect(server.requests).toHaveLength(2);
  expect(JSON.parse(server.requests[1]!)).toMatchObject({ turnId: address.turnId, task: "Changed task" });
  expect(server.executions).toBe(1);
});

test.each([
  { configuration: undefined },
  { caller: { ...caller, tenantId: "other-tenant" } },
  { caller: { ...caller, principalId: "other-principal" } },
  { destination: "https://other.example" },
  { configuration: { ...configuration, workspaceId: "other-workspace" } },
  { configuration: { ...configuration, issuer: "" } },
  { configuration: { ...configuration, resource: "" } },
  { configuration: { ...configuration, tokenEnv: "" } },
])("rejects an unbound submit before resolving the secret or sending a request (%j)", async override => {
  const post = vi.fn<typeof fetch>();
  const resolveSecret = vi.fn(() => fakeTurnToken);
  const env = { get [configuration.tokenEnv]() { return resolveSecret(); } };
  await expect(submitSessionTurn(address, task, { ...options, ...override, env, fetch: post })).rejects.toThrow();
  expect(resolveSecret).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

test("requires a configured secret before sending a request", async () => {
  const post = vi.fn<typeof fetch>();
  await expect(submitSessionTurn(address, task, { ...options, env: {}, fetch: post })).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});

test("refuses a redirect without following or retrying it", async () => {
  const post = vi.fn<typeof fetch>(async (input, init) => {
    expect(input).toBe(fakeTurnOrigin + path);
    expect(init?.redirect).toBe("manual");
    return Response.redirect("https://other.example/receive", 307);
  });
  await expect(submitSessionTurn(address, task, { ...options, fetch: post })).rejects.toMatchObject({ code: 307 });
  expect(post).toHaveBeenCalledTimes(1);
});

test.each([
  [201, fixture.cli.response.body],
  [200, { ...fixture.cli.response.body, turnId: "other-turn" }],
  [200, { ...fixture.cli.response.body, streamRef: "" }],
])("rejects an invalid acknowledgement without retrying (HTTP %i, %j)", async (status, receipt) => {
  const post = vi.fn<typeof fetch>(async () => Response.json(receipt, { status }));
  await expect(submitSessionTurn(address, task, { ...options, fetch: post })).rejects.toThrow();
  expect(post).toHaveBeenCalledTimes(1);
});

test("stops on authority refusal without retrying", async () => {
  const server = fakeSessionTurnServer({ generationId: "other-generation" });
  await expect(submitSessionTurn(address, task, { ...options, fetch: server.fetch })).rejects.toMatchObject({ code: 403 });
  expect(server.requests).toHaveLength(1);
  expect(server.executions).toBe(0);
});

test.each(["\r\n", "\r"] as const)("delivers a split UTF-8 and SSE tool result once with line ending %j", async lineEnding => {
  const server = fakeSessionTurnServer({ splitUtf8: true, splitFraming: true, repeatFrame: lineEnding === "\r\n", lineEnding });
  const bound = { ...options, fetch: server.fetch };
  await submitSessionTurn(address, task, bound);
  const render = vi.fn(async (data: unknown) => {
    expect(data).toMatchObject({ name: "bash", tool_call_id: "fixture-call", result: { stdout: "café 🧪" } });
    await Promise.resolve();
    server.releaseTerminal();
  });
  const result = await streamSessionTurn({ ...address, afterSequence: 0 }, async event => {
    if (event.type === "output") await render(event.data);
  }, bound);
  expect(render).toHaveBeenCalledTimes(1);
  expect(result).toEqual({ status: "terminal", cursor: 2, terminal: fixture.stream.response.events[0] });
  expect(server.streamRequests.map(raw => JSON.parse(raw))).toEqual([{ ...address, afterSequence: 0 }]);
});

test.each([
  fixture.refusals.quota.event,
  fixture.refusals.budget.event,
  { ...fixture.refusals.quota.event, code: "fixture_unknown_refusal" },
])("surfaces the complete terminal meter and refusal $code", async terminal => {
  const server = fakeSessionTurnServer({ terminal });
  const post = vi.fn(server.fetch);
  const bound = { ...options, fetch: post };
  await submitSessionTurn(address, task, bound);
  server.releaseTerminal();
  const deliver = vi.fn();
  await expect(streamSessionTurn(fixture.stream.request.body, deliver, bound))
    .resolves.toEqual({ status: "terminal", cursor: 2, terminal });
  expect(deliver).toHaveBeenCalledExactlyOnceWith(terminal);
  expect(post).toHaveBeenLastCalledWith(fakeTurnOrigin + fixture.stream.request.path, expect.objectContaining({
    method: fixture.stream.request.method,
    redirect: "manual",
    headers: { Authorization: `Bearer ${fakeTurnToken}`, "Content-Type": "application/json" },
  }));
  expect(server.streamRequests.map(raw => JSON.parse(raw))).toEqual([fixture.stream.request.body]);
});

test("keeps the cursor at the last delivered event when the next frame is malformed", async () => {
  const server = fakeSessionTurnServer({ malformedFrame: true });
  const bound = { ...options, fetch: server.fetch };
  await submitSessionTurn(address, task, bound);
  const deliver = vi.fn(() => server.releaseTerminal());
  await expect(streamSessionTurn({ ...address, afterSequence: 0 }, deliver, bound))
    .resolves.toEqual({ status: "invalid-event", cursor: 1 });
  expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sequence: 1 }));
});

test("rejects an SSE ID prefixed by a BOM after the start of the stream", async () => {
  const event = fixture.stream.response.events[0];
  const post: typeof fetch = async () => new Response(`\uFEFF: ready\n\n\uFEFFid: 2\ndata: ${JSON.stringify(event)}\n\n`, {
    headers: { "Content-Type": fixture.stream.response.contentType },
  });
  const deliver = vi.fn();
  await expect(streamSessionTurn(fixture.stream.request.body, deliver, { ...options, fetch: post }))
    .resolves.toEqual({ status: "invalid-event", cursor: 1 });
  expect(deliver).not.toHaveBeenCalled();
});

test.each([
  ["2", { ...fixture.stream.response.events[0], turnId: "wrong-turn" }, "invalid-event"],
  ["3", fixture.stream.response.events[0], "invalid-event"],
  ["3", { ...fixture.stream.response.events[0], sequence: 3 }, "gap"],
] as const)("keeps the cursor at 1 for SSE ID %s and event %j", async (id, event, status) => {
  const post = vi.fn<typeof fetch>(async () => new Response(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  }));
  const deliver = vi.fn();
  await expect(streamSessionTurn(fixture.stream.request.body, deliver, { ...options, fetch: post }))
    .resolves.toEqual({ status, cursor: 1 });
  expect(deliver).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
});

test("bounds UTF-8 bytes in the whole SSE frame, including comments", async () => {
  const event = fixture.stream.response.events[0];
  const text = `: ${"é".repeat(32 * 1024)}\nid: 2\ndata: ${JSON.stringify(event)}\n\n`;
  const bytes = new TextEncoder().encode(text);
  const cancel = vi.fn();
  const deliver = vi.fn();
  const post: typeof fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(bytes); }, cancel,
  }), { headers: { "Content-Type": fixture.stream.response.contentType } });
  await expect(streamSessionTurn(fixture.stream.request.body, deliver, { ...options, fetch: post }))
    .resolves.toEqual({ status: "invalid-event", cursor: 1 });
  expect(deliver).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledTimes(1);
});

test("refuses a stream against an unbound destination before resolving the secret", async () => {
  const post = vi.fn<typeof fetch>();
  const resolveSecret = vi.fn(() => fakeTurnToken);
  const env = { get [configuration.tokenEnv]() { return resolveSecret(); } };
  await expect(streamSessionTurn(fixture.stream.request.body, vi.fn(), {
    ...options, destination: "https://other.example", env, fetch: post,
  })).rejects.toThrow();
  expect(resolveSecret).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

test.each([
  [307, () => Response.redirect("https://other.example/receive", 307)],
  ["content-type", () => new Response("{}", { headers: { "Content-Type": "application/json" } })],
] as const)("refuses the stream response with code %s", async (code, response) => {
  const post = vi.fn<typeof fetch>(async () => response());
  const deliver = vi.fn();
  await expect(streamSessionTurn(fixture.stream.request.body, deliver, { ...options, fetch: post }))
    .rejects.toMatchObject({ code });
  expect(deliver).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledExactlyOnceWith(fakeTurnOrigin + fixture.stream.request.path,
    expect.objectContaining({ redirect: "manual" }));
});

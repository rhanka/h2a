import { expect, test, vi } from "vitest";
import { openSessionChat } from "../native-terminal/session-chat-pane.js";
import { PanelInputParser } from "../native-terminal/panel-input.js";
import fixture from "./fixtures/session-turn.json";
import * as mesh from "./session-chat.js";
test("authenticates submit, retries a lost acknowledgement and surfaces conflicting input", async () => {
  const { body, path } = fixture.cli.request;
  const { task, payloadDigest: _, ...address } = body;
  const post = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: "invalid_session_turn" }, { status: 400 }))
    .mockRejectedValueOnce(new TypeError("lost acknowledgement"))
    .mockResolvedValueOnce(Response.json(fixture.cli.response.body))
    .mockResolvedValueOnce(new Response(null, { status: 409 }));
  const chat = mesh.sessionChatTransport("https://mesh.example", () => "fixture-token", post);
  await chat.probe();
  await expect(chat.submit(address, task)).rejects.toThrow("lost acknowledgement");
  await expect(chat.submit(address, task)).resolves.toEqual(fixture.cli.response.body);
  for (const [url, request] of post.mock.calls.slice(1, 3)) {
    expect(url).toBe(`https://mesh.example${path}`);
    expect(request).toMatchObject({ method: "POST", headers: { Authorization: "Bearer fixture-token" } });
    expect(JSON.parse(String(request?.body))).toEqual(body);
  }
  await expect(chat.submit(address, "Changed task")).rejects.toMatchObject({ code: 409 });
});

test.each([["final", "Completed"], ["cancelled", "Cancelled"], ["exhausted", "Limit exhausted"], ["failed", "Failed"]])(
  "detaches, resumes, and renders the %s outcome with its final meter", async (reason, label) => {
  const terminal = fixture.stream.response.events[0]!;
  const first = { ...terminal, type: "output", sequence: 1, data: "Example answer", meter: { ...terminal.meter, inputTokens: 99 } };
  const frame = (event: typeof terminal | typeof first, turnId: string) =>
    new TextEncoder().encode(`id: ${event.sequence}\r\ndata: ${JSON.stringify({ ...event, turnId })}\r\n\r\n`);
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const sse = (init: RequestInit | undefined, events: (typeof first)[]) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
      for (const event of events) controller.enqueue(frame(event, JSON.parse(String(init?.body)).turnId));
      init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
  const post = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: "invalid_session_turn" }, { status: 400 }))
    .mockImplementationOnce(async (_url, init) => Response.json({ ...fixture.cli.response.body, turnId: JSON.parse(String(init?.body)).turnId }))
    .mockImplementationOnce(async (_url, init) => sse(init, [first, first]))
    .mockImplementationOnce(async (_url, init) => sse(init, []))
    .mockResolvedValue(new Response(null, { status: 204 }));
  const transport = mesh.sessionChatTransport("https://mesh.example", () => "fixture-token", post);
  const { turnId: _, ...address } = fixture.cancel.request.body;
  const connect = vi.spyOn(mesh, "stationSessionChat").mockReturnValue({ transport, address });
  try {
    const pane = openSessionChat(undefined, {}, () => {}, () => {}, line => [line]);
    await vi.waitFor(() => expect(pane.render(80, 24).join(" ")).toContain("Enter to send"));
    pane.handleKey({ type: "char", char: "Question" });
    pane.handleKey({ type: "enter" });
    await vi.waitFor(() => expect(pane.render(80, 24)).toContain("99 in · 12 out"));
    pane.handleKey({ type: "escape" });
    expect(post.mock.calls[2]![1]?.signal?.aborted).toBe(true);
    pane.resume();
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(4));
    const { turnId } = JSON.parse(String(post.mock.calls[1]![1]?.body));
    expect(JSON.parse(String(post.mock.calls[3]![1]?.body))).toEqual({ ...fixture.stream.request.body, turnId });
    const [interrupt] = new PanelInputParser().feed(Uint8Array.of(3), { panelFocus: true, bracketedPasteEnabled: false });
    pane.handleKey(interrupt!);
    pane.handleKey(interrupt!);
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(6));
    for (const [url, init] of post.mock.calls.slice(-2)) {
      expect(url).toBe(`https://mesh.example${fixture.cancel.request.path}`);
      expect(JSON.parse(String(init?.body))).toEqual({ ...fixture.cancel.request.body, turnId });
    }
    stream.enqueue(frame({ ...terminal, reason }, turnId));
    await vi.waitFor(() => expect(pane.render(80, 24)).toContain(label));
    const screen = pane.render(80, 24);
    expect(screen.filter(line => line.includes("Example answer"))).toEqual(["Example answer"]);
    expect(screen).toContain("160 in · 12 out");
    expect(screen.join(" ")).not.toContain("99 in");
  } finally {
    connect.mockRestore();
  }
});

test("frees the draft after a definitive refusal and abandons a submission that was never acknowledged", async () => {
  const terminal = fixture.stream.response.events[0]!;
  const sent = (call: number) => JSON.parse(String(post.mock.calls[call]![1]?.body));
  const post = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: "invalid_session_turn" }, { status: 400 }))
    .mockResolvedValueOnce(new Response(null, { status: 422 }))
    .mockRejectedValueOnce(new TypeError("lost acknowledgement"))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockImplementationOnce(async (_url, init) => Response.json({ ...fixture.cli.response.body, turnId: JSON.parse(String(init?.body)).turnId }))
    .mockImplementationOnce(async (_url, init) => new Response(
      `id: 1\ndata: ${JSON.stringify({ ...terminal, sequence: 1, turnId: JSON.parse(String(init?.body)).turnId })}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } }));
  const transport = mesh.sessionChatTransport("https://mesh.example", () => "fixture-token", post);
  const { turnId: _, ...address } = fixture.cancel.request.body;
  const connect = vi.spyOn(mesh, "stationSessionChat").mockReturnValue({ transport, address });
  try {
    const pane = openSessionChat(undefined, {}, () => {}, () => {}, line => [line]);
    const screen = () => pane.render(80, 24).join(" ");
    await vi.waitFor(() => expect(screen()).toContain("Enter to send"));
    pane.handleKey({ type: "char", char: "First" });
    pane.handleKey({ type: "enter" });
    await vi.waitFor(() => expect(screen()).toContain("Submit refused (HTTP 422)"));
    // The mesh refused the turn for good: the pane holds nothing and the edited draft is a new turn.
    expect(pane.hasTurn()).toBe(false);
    pane.handleKey({ type: "char", char: "!" });
    pane.handleKey({ type: "enter" });
    await vi.waitFor(() => expect(screen()).toContain("Ctrl-C to abandon"));
    expect(sent(2)).toMatchObject({ task: "First!" });
    expect(sent(2).turnId).not.toBe(sent(1).turnId);
    // Never acknowledged: the same turn stays replayable, and an edited draft is refused until the user abandons it.
    expect(pane.hasTurn()).toBe(true);
    pane.handleKey({ type: "backspace" });
    pane.handleKey({ type: "enter" });
    expect(screen()).toContain("Turn input conflict · Ctrl-C to abandon");
    expect(post).toHaveBeenCalledTimes(3);
    pane.handleKey({ type: "interrupt" });
    expect(pane.hasTurn()).toBe(false);
    expect(screen()).toContain("Submission abandoned");
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(4));
    expect(post.mock.calls[3]![0]).toBe(`https://mesh.example${fixture.cancel.request.path}`);
    expect(sent(3)).toEqual({ ...address, turnId: sent(2).turnId });
    pane.handleKey({ type: "enter" });
    await vi.waitFor(() => expect(screen()).toContain("Completed"));
    expect(sent(4)).toMatchObject({ task: "First" });
    expect([sent(1).turnId, sent(2).turnId]).not.toContain(sent(4).turnId);
  } finally {
    connect.mockRestore();
  }
});

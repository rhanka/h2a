import { expect, test, vi } from "vitest";
import { openSessionChat } from "../native-terminal/session-chat-pane.js";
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

test("renders text once and replaces cumulative usage with the latest snapshot", async () => {
  const terminal = fixture.stream.response.events[0]!;
  const first = { ...terminal, type: "output", sequence: 1, data: "Example answer", meter: { ...terminal.meter, inputTokens: 99 } };
  const frames = [first, first, terminal].map(event => `id: ${event.sequence}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join("");
  const post = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: "invalid_session_turn" }, { status: 400 }))
    .mockImplementationOnce(async (_url, init) => Response.json({ ...fixture.cli.response.body, turnId: JSON.parse(String(init?.body)).turnId }))
    .mockImplementationOnce(async (_url, init) => {
      const { turnId } = JSON.parse(String(init?.body));
      return new Response(frames.replaceAll(terminal.turnId, turnId), { headers: { "Content-Type": "text/event-stream" } });
    });
  const transport = mesh.sessionChatTransport("https://mesh.example", () => "fixture-token", post);
  const { turnId: _, ...address } = fixture.cancel.request.body;
  const connect = vi.spyOn(mesh, "stationSessionChat").mockReturnValue({ transport, address });
  try {
    const pane = openSessionChat(undefined, {}, () => {}, () => {}, line => [line]);
    await vi.waitFor(() => expect(pane.render(80, 24).join(" ")).toContain("Enter to send"));
    pane.handleKey({ type: "char", char: "Question" });
    pane.handleKey({ type: "enter" });
    await vi.waitFor(() => expect(pane.render(80, 24)).toContain("final"));
    const screen = pane.render(80, 24);
    expect(screen.filter(line => line.includes("Example answer"))).toEqual(["Example answer"]);
    expect(screen).toContain("160 in · 12 out");
    expect(screen.join(" ")).not.toContain("99 in");
  } finally {
    connect.mockRestore();
  }
});

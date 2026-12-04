import { expect, test, vi } from "vitest";
import fixture from "./fixtures/session-turn.json";
import { sessionChatTransport } from "./session-chat.js";
test("authenticates submit, retries a lost acknowledgement and surfaces conflicting input", async () => {
  const { body, path } = fixture.cli.request;
  const { task, payloadDigest: _, ...address } = body;
  const post = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: "invalid_session_turn" }, { status: 400 }))
    .mockRejectedValueOnce(new TypeError("lost acknowledgement"))
    .mockResolvedValueOnce(Response.json(fixture.cli.response.body))
    .mockResolvedValueOnce(new Response(null, { status: 409 }));
  const chat = sessionChatTransport("https://mesh.example", () => "fixture-token", post);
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

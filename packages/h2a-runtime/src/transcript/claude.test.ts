import { describe, expect, it } from "vitest";
import { claudeReader } from "./claude.js";
import { TurnLog, turnText } from "./turns.js";

// Fictitious transcript written to match the Claude Code record layout.
const at = "2026-02-05T12:00:00.000Z";
const assistant = (...content: unknown[]) => ({
  type: "assistant", sessionId: "orchard", timestamp: at, message: { role: "assistant", type: "message", content },
});
const toolResult = (id: string, content: unknown, error = false) => ({
  type: "user", sessionId: "orchard", timestamp: at,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: error }] },
  toolUseResult: { stdout: "not read by the view" },
});
const records: Record<string, unknown>[] = [
  { type: "session-owner", sessionId: "orchard", via: "fixture" },
  { type: "user", sessionId: "orchard", timestamp: at, message: { role: "user", content: "Check the orchard" } },
  { type: "user", isMeta: true, message: { role: "user", content: "Injected reminder" } },
  assistant({ type: "thinking", thinking: "Hidden reasoning", signature: "sig" }),
  assistant({ type: "text", text: "I list the trees first." }),
  assistant({ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls orchard", description: "List trees" } }),
  // The request mirror repeats the same blocks and must not show twice.
  { type: "api-request-blob", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls orchard" } }] } },
  toolResult("toolu_1", "cedar\nbirch\n"),
  assistant({ type: "tool_use", id: "toolu_2", name: "Read", input: { file_path: "/example/orchard/notes.md" } }),
  toolResult("toolu_2", [{ type: "text", text: "File does not exist." }], true),
  assistant({ type: "tool_use", id: "toolu_3", name: "SendMessage", input: { to: "gardener", message: "Two trees found" } }),
  { type: "user", timestamp: at, origin: { kind: "peer", name: "gardener" }, message: { role: "user", content: "Water the cedar" } },
  { type: "user", isSidechain: true, agentId: "child-a", message: { role: "user", content: [{ type: "text", text: "Inspect the birch" }] } },
  { type: "system", subtype: "turn_duration", durationMs: 12 },
];

describe("claude transcript reader", () => {
  it("shows text, each call with its main argument and result, user and brief turns", () => {
    const log = new TurnLog();
    for (const record of records) for (const event of claudeReader.parse(record)) log.push(event);
    expect(log.turns.map(turnText)).toEqual([
      "User · Check the orchard",
      "Assistant · I list the trees first.",
      "Tool · Bash · ls orchard\n  → cedar (+1 lines)",
      "Tool · Read · …/notes.md\n  → error · File does not exist.",
      "Tool · SendMessage · Two trees found",
      "Brief · Water the cedar",
      "Brief · Inspect the birch",
    ]);
    expect(log.turns[0]).toEqual({ role: "user", text: "Check the orchard", at });
    expect(log.turns[2]).toEqual({
      role: "tool", at, tool: { name: "Bash", argument: "ls orchard", resultSummary: "cedar (+1 lines)" },
    });
  });
});

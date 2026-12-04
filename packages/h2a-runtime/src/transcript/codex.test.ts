import { describe, expect, it } from "vitest";
import { codexReader } from "./codex.js";
import { TurnLog, turnText } from "./turns.js";

// Fictitious rollout written to match the Codex record layout.
const at = "2026-02-05T12:00:00.000Z";
const item = (payload: unknown) => ({ timestamp: at, type: "response_item", payload });
const message = (role: string, type: string, text: string, phase?: string) =>
  item({ type: "message", role, content: [{ type, text }], ...(phase ? { phase } : {}) });
const records: Record<string, unknown>[] = [
  { timestamp: at, type: "session_meta", payload: { id: "orchard", session_id: "orchard", cwd: "/example/orchard", source: "exec" } },
  { timestamp: at, type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
  message("developer", "input_text", "Harness instructions"),
  message("user", "input_text", "Check the orchard"),
  item({ type: "reasoning", summary: [], encrypted_content: "opaque" }),
  message("assistant", "output_text", "I list the trees first.", "commentary"),
  item({ type: "custom_tool_call", call_id: "call_1", name: "exec", input: "ls orchard\nwc -l" }),
  { timestamp: at, type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", aggregated_output: "cedar" } } },
  item({ type: "custom_tool_call_output", call_id: "call_1", output: [{ type: "input_text", text: "cedar\nbirch" }, { type: "input_text", text: "exit 0" }] }),
  item({ type: "function_call", call_id: "call_2", name: "wait", arguments: '{"cell_id":"cell-7","yield_time_ms":1000}' }),
  item({ type: "function_call_output", call_id: "call_2", output: "still running" }),
  { role: "assistant", content: "Older rollouts write the item without an envelope" },
  message("assistant", "output_text", "Two trees found.", "final_answer"),
  { timestamp: at, type: "event_msg", payload: { type: "task_complete", last_agent_message: "Two trees found." } },
];

describe("codex transcript reader", () => {
  it("shows user and assistant messages and pairs each call with its output", () => {
    const log = new TurnLog();
    for (const record of records) for (const event of codexReader.parse(record)) log.push(event);
    expect(log.turns.map(turnText)).toEqual([
      "User · Check the orchard",
      "Assistant · I list the trees first.",
      "Tool · exec · ls orchard wc -l\n  → cedar (+2 lines)",
      "Tool · wait · cell-7\n  → still running",
      "Assistant · Older rollouts write the item without an envelope",
      "Assistant · Two trees found.",
    ]);
    expect(log.turns[1]).toEqual({ role: "assistant", text: "I list the trees first.", at });
  });
});

import { describe, expect, it } from "vitest";
import { museReader } from "./muse.js";
import { TurnLog, turnText } from "./turns.js";

// Fictitious session log written to match the Muse record layout.
const recorded_at = Date.UTC(2026, 1, 5, 12) * 1_000;
const frame = (payload_type: string, payload: unknown) => ({ payload_type, payload, recorded_at, stream: { id: "orchard", kind: "session" } });
const run = (event: unknown) => frame("runtime.session", { kind: "run", run_id: "run-1", event });
const earlier = frame("runtime.user_intent.accepted", { model_messages: [{ content: [{ kind: "text", text: "Earlier request" }] }] });
const records: Record<string, unknown>[] = [
  { retained_frame: "session_permission_transaction", children: [{ child_index: 0, record_json: JSON.stringify(earlier) }, { record_json: "not json" }] },
  frame("runtime.session.metadata", { kind: "metadata", record: { workspace_root: "/example/orchard", model_id: "fixture" } }),
  frame("runtime.user_intent.accepted", { surface: "exec", model_messages: [{ content: [{ kind: "text", text: "Check the orchard" }] }] }),
  run({ kind: "model_response_created", response_id: "resp-1" }),
  run({ kind: "reasoning_summary_committed", text: "Hidden reasoning" }),
  run({ kind: "assistant_message_committed", phase: "commentary", text: "I list the trees first." }),
  run({ kind: "assistant_tool_calls_committed", tool_calls: [
    { id: "item-1", call_id: "call-1", name: "bash", args: '{"command":"ls orchard","description":"List trees"}' },
    { id: "item-2", call_id: "call-2", name: "read_file", args: '{"path":"/example/orchard/notes.md","offset":4}' },
  ] }),
  frame("tool_batch.effect.started", { kind: "tool_batch_effect", record: { call_id: "call-1", tool_name: "bash" } }),
  run({ kind: "tool_result_batch_committed", results: [
    { tool_call_id: "call-1", tool_call_index: 0, text: "cedar\nbirch" },
    { tool_call_id: "call-2", tool_call_index: 1, text: "Water on Monday" },
  ] }),
  run({ kind: "tool_call_started", name: "inspect", args: "not shown" }),
  run({ kind: "assistant_message_committed", phase: "final_answer", text: "Two trees found." }),
  frame("session.end", { kind: "session_end" }),
];

describe("muse transcript reader", () => {
  it("shows the request, assistant messages and each call with its result", () => {
    const log = new TurnLog();
    for (const record of records) for (const event of museReader.parse(record)) log.push(event);
    expect(log.turns.map(turnText)).toEqual([
      "User · Earlier request",
      "User · Check the orchard",
      "Assistant · I list the trees first.",
      "Tool · bash · ls orchard\n  → cedar (+1 lines)",
      "Tool · read_file · …/notes.md\n  → Water on Monday",
      "Tool · inspect",
      "Assistant · Two trees found.",
    ]);
    expect(log.turns[2]).toEqual({ role: "assistant", text: "I list the trees first.", at: "2026-02-05T12:00:00.000Z" });
  });
});

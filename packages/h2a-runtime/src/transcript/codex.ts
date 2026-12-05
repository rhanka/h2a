import { asRecord, blockText, mainArgument, type TranscriptReader } from "./turns.js";

const CALLS = new Set(["function_call", "custom_tool_call", "local_shell_call"]);
const OUTPUTS = new Set(["function_call_output", "custom_tool_call_output"]);

/**
 * Codex session rollout (`<codex home>/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`).
 * Turns are the `response_item` records; `event_msg` mirrors them and
 * `developer` messages carry the harness instructions.
 */
export const codexReader: TranscriptReader = {
  provider: "codex",
  parse(record) {
    // An older rollout writes the item at the top level, without the envelope.
    const item = record.type === "response_item" ? asRecord(record.payload)
      : record.payload === undefined && typeof record.role === "string" ? record : {};
    const at = typeof record.timestamp === "string" ? { at: record.timestamp } : {};
    const callId = typeof item.call_id === "string" ? item.call_id : undefined;
    const type = String(item.type ?? "message");
    if (CALLS.has(type)) {
      const name = typeof item.name === "string" ? item.name : type;
      const turn = { role: "tool" as const, tool: { name, argument: mainArgument(item.arguments ?? item.input ?? item.action) }, ...at };
      return [callId ? { turn, callId } : { turn }];
    }
    if (OUTPUTS.has(type)) return callId ? [{ callId, result: blockText(item.output) }] : [];
    if (type !== "message" || (item.role !== "user" && item.role !== "assistant")) return [];
    return [{ turn: { role: item.role, text: blockText(item.content), ...at } }];
  },
};

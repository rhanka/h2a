import { asRecord, blockText, mainArgument, type TranscriptReader, type TurnEvent } from "./turns.js";

/**
 * Claude Code project transcript (`<config>/projects/<slug>/<id>.jsonl`).
 * Only `user` and `assistant` records are turns: the same file also holds
 * request mirrors (`api-request-blob`), attachments and bookkeeping records.
 */
export const claudeReader: TranscriptReader = {
  provider: "claude",
  parse(record) {
    if ((record.type !== "user" && record.type !== "assistant") || record.isMeta === true) return [];
    const message = asRecord(record.message);
    const at = typeof record.timestamp === "string" ? { at: record.timestamp } : {};
    const blocks: unknown[] = typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : Array.isArray(message.content) ? message.content : [];
    // A turn written by another agent is a brief: a sub-agent mission or a peer message.
    const delegated = record.isSidechain === true || (asRecord(record.origin).kind ?? "human") !== "human";
    const role = record.type === "assistant" ? "assistant" : delegated ? "brief" : "user";
    return blocks.flatMap((item): TurnEvent[] => {
      const block = asRecord(item);
      if (block.type === "text") {
        return typeof block.text === "string" ? [{ turn: { role, text: block.text, ...at } }] : [];
      }
      if (block.type === "tool_use" && typeof block.name === "string") {
        const turn = { role: "tool" as const, tool: { name: block.name, argument: mainArgument(block.input) }, ...at };
        return [typeof block.id === "string" ? { turn, callId: block.id } : { turn }];
      }
      if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        return [{ callId: block.tool_use_id, result: blockText(block.content), failed: block.is_error === true }];
      }
      return []; // reasoning and images are not shown
    });
  },
};

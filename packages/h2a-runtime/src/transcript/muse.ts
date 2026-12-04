import { asRecord, blockText, mainArgument, tryJson, type TranscriptReader, type TurnEvent } from "./turns.js";

const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

/**
 * Muse session log (`<data home>/muse/sessions/YYYY/MM/DD/<id>/session.jsonl`).
 * Turns are a few `runtime.session` event kinds among many bookkeeping
 * records; a retained frame nests earlier records as JSON strings.
 */
export const museReader: TranscriptReader = {
  provider: "muse",
  parse(record): TurnEvent[] {
    if (typeof record.retained_frame === "string") {
      return list(record.children).slice(-240).flatMap((child) => {
        const json = asRecord(child).record_json;
        const inner = typeof json === "string" ? tryJson(json) : undefined;
        return inner && inner.retained_frame === undefined ? museReader.parse(inner) : [];
      });
    }
    const payload = asRecord(record.payload);
    // Muse stamps a record in microseconds.
    const at = typeof record.recorded_at === "number" ? { at: new Date(record.recorded_at / 1_000).toISOString() } : {};
    if (record.payload_type === "runtime.user_intent.accepted") {
      return list(payload.model_messages).map((message) => ({
        turn: { role: "user" as const, text: blockText(asRecord(message).content), ...at },
      }));
    }
    if (record.payload_type !== "runtime.session") return [];
    const event = asRecord(payload.event);
    switch (event.kind) {
      case "assistant_message_committed":
        return typeof event.text === "string" ? [{ turn: { role: "assistant", text: event.text, ...at } }] : [];
      case "assistant_tool_calls_committed":
        return list(event.tool_calls).map((item) => {
          const call = asRecord(item);
          const turn = { role: "tool" as const, tool: { name: String(call.name ?? "tool"), argument: mainArgument(call.args) }, ...at };
          return typeof call.call_id === "string" ? { turn, callId: call.call_id } : { turn };
        });
      case "tool_call_started": // earlier releases: one record per call, no result record
        return [{ turn: { role: "tool", tool: { name: String(event.name ?? "tool") }, ...at } }];
      case "tool_result_batch_committed":
        return list(event.results).flatMap((item) => {
          const result = asRecord(item);
          return typeof result.tool_call_id === "string" ? [{ callId: result.tool_call_id, result: blockText(result.text) }] : [];
        });
      default:
        return [];
    }
  },
};

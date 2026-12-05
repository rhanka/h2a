/**
 * Host-neutral turn model of an agent transcript (`TranscriptTurnV1`).
 * Pure: no node, terminal or h2a import, so the shared pane library and a
 * remote client can host the same code.
 */
export type TranscriptRole = "user" | "brief" | "assistant" | "tool" | "output";

export type TranscriptTurnV1 = {
  role: TranscriptRole;
  text?: string;
  /** A tool call, grouped with the one-line summary of its result. */
  tool?: { name: string; argument?: string; resultSummary?: string };
  at?: string;
  childRef?: string;
};

/** What a provider parser yields for one record: a turn, or the result of an earlier call. */
export type TurnEvent =
  | { turn: TranscriptTurnV1; callId?: string }
  | { callId: string; result: string; failed?: boolean };

/** One provider format. `parse` never throws and returns [] for a record it does not show. */
export type TranscriptReader = Readonly<{
  provider: string;
  parse(record: Record<string, unknown>): TurnEvent[];
}>;

const MAIN_KEYS = ["command", "cmd", "file_path", "path", "notebook_path", "pattern", "query", "url", "message", "description", "prompt"];
const TEXT_PARTS = new Set(["text", "input_text", "output_text"]);
const RAW_LIMIT = 4_096;
const LABEL: Record<TranscriptRole, string> = { user: "User", brief: "Brief", assistant: "Assistant", tool: "Tool", output: "" };

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function tryJson(text: string): Record<string, unknown> | undefined {
  try { return asRecord(JSON.parse(text)); } catch { return undefined; }
}

/** Text of a content value: a string, or the text parts of a block list. */
export function blockText(value: unknown): string {
  if (typeof value === "string") return value;
  return (Array.isArray(value) ? value : []).map((item) => {
    const part = asRecord(item);
    const type = part.type ?? part.kind;
    return typeof part.text === "string" && (type === undefined || TEXT_PARTS.has(String(type))) ? part.text : "";
  }).filter(Boolean).join("\n");
}

/** The one argument that tells what a call does: its command, or its path cut to the file name. */
export function mainArgument(input: unknown): string {
  if (typeof input === "string") {
    const fields = /^\s*\{/.test(input) ? tryJson(input) : undefined;
    return fields ? mainArgument(fields) : input.slice(0, RAW_LIMIT);
  }
  const fields = asRecord(input);
  const filled = (key: string) => typeof fields[key] === "string" && fields[key] !== "";
  const key = MAIN_KEYS.find(filled) ?? Object.keys(fields).find(filled);
  const value = key ? String(fields[key]) : "";
  return key?.endsWith("path") && value.includes("/")
    ? `…/${value.slice(value.lastIndexOf("/") + 1)}` : value.slice(0, RAW_LIMIT);
}

export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function summarize(result: string): string {
  const lines = result.split("\n").filter((line) => line.trim());
  if (lines.length === 0) return "(no output)";
  return oneLine(lines[0]!, 120) + (lines.length > 1 ? ` (+${lines.length - 1} lines)` : "");
}

/** Plain text of a turn. A call and its result stay together on two lines. */
export function turnText(turn: TranscriptTurnV1): string {
  if (!turn.tool) return turn.role === "output" ? turn.text ?? "" : `${LABEL[turn.role]} · ${turn.text ?? ""}`;
  const head = ["Tool", turn.tool.name, turn.tool.argument].filter(Boolean).join(" · ");
  return turn.tool.resultSummary ? `${head}\n  → ${turn.tool.resultSummary}` : head;
}

/**
 * Bounded turn list of one conversation. Every text goes through `scrub`
 * before it is cut, so a credential cannot survive as a truncated prefix.
 */
export class TurnLog {
  readonly turns: TranscriptTurnV1[] = [];
  /** Moves each time a turn is added or a result joins its call. */
  revision = 0;
  readonly #calls = new Map<string, TranscriptTurnV1>();

  constructor(readonly scrub: (text: string) => string = (text) => text, readonly limit = 240) {}

  push(event: TurnEvent): void {
    if ("result" in event) {
      const call = this.#calls.get(event.callId);
      if (!call?.tool) return; // its call is older than the retained window
      this.#calls.delete(event.callId);
      this.revision += 1;
      call.tool.resultSummary = (event.failed ? "error · " : "") + summarize(this.scrub(event.result.slice(0, RAW_LIMIT)));
      return;
    }
    const { text, tool, ...rest } = event.turn;
    const clean = text === undefined ? "" : this.scrub(text).trim().slice(0, 8_192);
    if (!tool && !clean) return;
    const argument = tool?.argument ? oneLine(this.scrub(tool.argument), 160) : "";
    const turn: TranscriptTurnV1 = {
      ...rest,
      ...(clean ? { text: clean } : {}),
      ...(tool ? { tool: { name: oneLine(this.scrub(tool.name), 64), ...(argument ? { argument } : {}) } } : {}),
    };
    this.turns.push(turn);
    this.revision += 1;
    if (this.turns.length > this.limit) this.turns.splice(0, this.turns.length - this.limit);
    if (!event.callId || !tool) return;
    if (this.#calls.size >= 512) this.#calls.clear();
    this.#calls.set(event.callId, turn);
  }
}

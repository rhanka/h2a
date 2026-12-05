import { describe, expect, it } from "vitest";
import { blockText, mainArgument, TurnLog, turnText } from "./turns.js";

describe("neutral transcript turns", () => {
  it("picks the command or the file name as the main argument of a call", () => {
    expect(mainArgument({ description: "List the orchard", command: "ls orchard" })).toBe("ls orchard");
    expect(mainArgument({ file_path: "/example/grove/notes.md", content: "Cedar" })).toBe("…/notes.md");
    expect(mainArgument('{"path":"grove/plan.md","offset":4}')).toBe("…/plan.md");
    expect(mainArgument("print('cedar')")).toBe("print('cedar')");
    expect(mainArgument({ questions: [{ question: "Which tree?" }] })).toBe("");
  });

  it("prints a call and its result on two lines", () => {
    expect(turnText({ role: "brief", text: "Water the grove" })).toBe("Brief · Water the grove");
    expect(turnText({ role: "output", text: "Raw line" })).toBe("Raw line");
    expect(turnText({ role: "tool", tool: { name: "Bash", argument: "ls", resultSummary: "cedar" } })).toBe("Tool · Bash · ls\n  → cedar");
  });

  it("reads text parts and skips reasoning, images and tool blocks", () => {
    expect(blockText("Plain")).toBe("Plain");
    expect(blockText([
      { type: "thinking", thinking: "Hidden" }, { type: "text", text: "Shown" },
      { kind: "text", text: "Also shown" }, { type: "tool_use", name: "inspect" },
    ])).toBe("Shown\nAlso shown");
  });

  it("groups a call with a one-line summary of its result", () => {
    const log = new TurnLog();
    log.push({ turn: { role: "user", text: "Check the orchard" } });
    log.push({ turn: { role: "tool", tool: { name: "Bash", argument: "ls   orchard\n  | wc -l" } }, callId: "call-1" });
    log.push({ callId: "call-1", result: "\ncedar\nbirch\nfig\n" });
    log.push({ callId: "call-unknown", result: "Ignored" });
    log.push({ turn: { role: "tool", tool: { name: "Read", argument: "…/notes.md" } }, callId: "call-2" });
    log.push({ callId: "call-2", result: "No such file", failed: true });
    log.push({ turn: { role: "tool", tool: { name: "Wait" } }, callId: "call-3" });
    log.push({ callId: "call-3", result: "  \n" });
    expect(log.turns.map(turnText)).toEqual([
      "User · Check the orchard",
      "Tool · Bash · ls orchard | wc -l\n  → cedar (+2 lines)",
      "Tool · Read · …/notes.md\n  → error · No such file",
      "Tool · Wait\n  → (no output)",
    ]);
  });

  it("scrubs before it cuts, drops empty turns and keeps the newest turns", () => {
    const log = new TurnLog((text) => text.replaceAll("fig-secret", "«redacted»"), 2);
    log.push({ turn: { role: "assistant", text: "   " } });
    log.push({ turn: { role: "brief", text: "Water the grove" } });
    log.push({ turn: { role: "tool", tool: { name: "Bash", argument: `${"x".repeat(150)} fig-secret` } }, callId: "call-1" });
    log.push({ turn: { role: "output", text: "Raw line with fig-secret" } });
    log.push({ callId: "call-1", result: "token fig-secret" });
    expect(log.turns.map(turnText)).toEqual([
      `Tool · Bash · ${"x".repeat(150)} «redacte…\n  → token «redacted»`,
      "Raw line with «redacted»",
    ]);
  });
});

import { describe, expect, it } from "vitest";
import { blockText, mainArgument, turnText } from "./turns.js";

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
});

import { describe, expect, it } from "vitest";
import { loadHeadlessTerminal } from "./headless-terminal.js";
import { selectionText, type SelectionTerminal } from "./session-selection.js";
import { UnmanagedTranscriptView } from "./unmanaged-transcript-view.js";

const ROWS = 8; // banner + six rows of text + footer
const entries = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `entry ${from + i}`);

/** The view, and the outer terminal it paints. */
async function open(initial: readonly string[], document = false) {
  let messages = initial;
  let first = 0;
  let cols = 20;
  let rows = ROWS;
  let frames = "";
  const view = new UnmanagedTranscriptView("fixture", {
    refresh: () => ({ messages, positions: messages.map((_, index) => first + index), reason: "" }),
  },
    "none", "banner", "footer", (frame) => { frames += frame; }, document);
  const Ctor = await loadHeadlessTerminal();
  const outer = new Ctor({ cols: 40, rows: 20, scrollback: 0, allowProposedApi: true });
  const screen = async (): Promise<string[]> => {
    view.refresh({ startRow: 1, startCol: 1, cols, rows }, 0, true);
    frames = "";
    await expect.poll(() => frames).not.toBe("");
    await new Promise<void>((resolve) => outer.write("\x1b[2J" + frames, resolve));
    const all = { anchor: { row: 0, col: 0 }, head: { row: rows - 1, col: cols - 1 } };
    const painted = selectionText(outer as unknown as SelectionTerminal, all);
    // What a selection copies is what is painted, whatever the position.
    expect(view.copy(all)).toBe(painted);
    const lines = painted.split("\n");
    expect([lines[0], lines.at(-1)]).toEqual(["banner", "footer"]);
    return lines.slice(1, -1);
  };
  return {
    view, screen,
    /** `dropped`: messages gone from the head since the start. */
    set: (next: readonly string[], dropped = 0) => { messages = next; first = dropped; },
    resize: (nextCols: number, nextRows = rows) => { cols = nextCols; rows = nextRows; },
  };
}

describe("read-only transcript view", () => {
  it("puts a short transcript at the bottom, newest message last", async () => {
    const { screen } = await open(["older", "newer\nsecond line"]);
    expect(await screen()).toEqual(["", "", "older", "", "newer", "second line"]);
  });

  it("follows new messages at the end, also past the retained limit", async () => {
    const { screen, set } = await open(entries(0, 10));
    expect(await screen()).toEqual(["", "entry 7", "", "entry 8", "", "entry 9"]);
    set(entries(0, 11));
    expect((await screen()).at(-1)).toBe("entry 10");
    set(entries(2, 12), 2);
    expect((await screen()).at(-1)).toBe("entry 11");
  });

  it("scrolls up to older rows, clamps at both ends and follows again from the end", async () => {
    const { view, screen, set } = await open(entries(0, 10));
    await screen();
    view.scroll(2);
    expect((await screen()).at(-1)).toBe("entry 8");
    view.scroll(1_000);
    expect(await screen()).toEqual(["entry 0", "", "entry 1", "", "entry 2", ""]);
    view.scroll(-1);
    expect((await screen())[1]).toBe("entry 1");
    view.scroll(-1_000);
    expect((await screen()).at(-1)).toBe("entry 9");
    set(entries(0, 11));
    expect((await screen()).at(-1)).toBe("entry 10");
  });

  it("keeps the rows on screen while messages are appended and dropped at the head", async () => {
    // Equal messages: only the position tells them apart.
    const same = ["Tool · Bash", "a", "Tool · Bash", "b", "Tool · Bash", "c", "Tool · Bash", "d", "Tool · Bash", "e"];
    const { view, screen, set } = await open(same);
    await screen();
    view.scroll(4);
    const before = await screen();
    expect(before).toEqual(["", "c", "", "Tool · Bash", "", "d"]);
    set([...same, "Tool · Bash", "f"]);
    expect(await screen()).toEqual(before);
    set([...same.slice(3), "Tool · Bash", "f", "g"], 3);
    expect(await screen()).toEqual(before);
    // The last message completed in place moves nothing above it.
    set([...same.slice(3), "Tool · Bash", "f", "g, completed", "h"], 3);
    expect(await screen()).toEqual(before);
  });

  it("keeps its place among equal messages, whatever was dropped", async () => {
    const calls = (count: number) => Array<string>(count).fill("Tool · Bash");
    const { view, screen, set } = await open(calls(20));
    await screen();
    view.scroll(20); // first row: the blank one above message 7
    await screen();
    set(calls(20), 4);
    await screen();
    set([...calls(18), "entry 22", "entry 23"], 4);
    await screen();
    view.scroll(-20); // ten messages down: 17, 18, 19
    expect(await screen()).toEqual(["", "Tool · Bash", "", "Tool · Bash", "", "Tool · Bash"]);
    view.scroll(-6); // 20, 21, then the first new text
    expect(await screen()).toEqual(["", "Tool · Bash", "", "Tool · Bash", "", "entry 22"]);
  });

  it("goes to the oldest retained row once the rows on screen are dropped", async () => {
    const { view, screen, set } = await open(entries(0, 10));
    await screen();
    view.scroll(1_000);
    await screen();
    set(entries(5, 15), 5);
    expect((await screen())[0]).toBe("entry 5");
  });

  it("keeps the first row on screen across a change of width and back", async () => {
    const long = Array.from({ length: 12 }, (_, i) => `${String.fromCharCode(97 + i)}`.repeat(50));
    const { view, screen, resize } = await open(long);
    await screen();
    view.scroll(11);
    const before = await screen();
    expect(before[0]).toMatch(/^([a-l])\1+$/);
    resize(33);
    expect((await screen())[0]![0]).toBe(before[0]![0]);
    resize(20);
    expect(await screen()).toEqual(before);
  });

  it("follows across a change of size at the end", async () => {
    const { screen, resize } = await open(entries(0, 10));
    await screen();
    resize(30, 6);
    expect(await screen()).toEqual(["", "entry 8", "", "entry 9"]);
    resize(30, 10);
    expect((await screen()).at(-1)).toBe("entry 9");
  });

  it("keeps the rows of a document that a greater height moved, across a later change of width", async () => {
    const lines = Array.from({ length: 14 }, (_, i) => `line ${i}`);
    const { view, screen, resize } = await open([lines.join("\n")], true);
    await screen();
    view.scroll(-100);
    expect(await screen()).toEqual(lines.slice(8));
    resize(20, 14);
    expect(await screen()).toEqual(lines.slice(2));
    resize(30, 8);
    expect(await screen()).toEqual(lines.slice(2, 8));
    resize(20, 18);
    expect((await screen()).slice(0, 14)).toEqual(lines);
    resize(30, 8);
    expect(await screen()).toEqual(lines.slice(0, 6));
  });

  it("keeps a document at its top, and scrolls it the same way", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`);
    const { view, screen } = await open([lines.join("\n")], true);
    expect(await screen()).toEqual(lines.slice(0, 6));
    view.scroll(-3);
    expect(await screen()).toEqual(lines.slice(3, 9));
    view.scroll(-100);
    expect(await screen()).toEqual(lines.slice(4));
    view.scroll(100);
    expect(await screen()).toEqual(lines.slice(0, 6));
    const short = await open(["title\ntext"], true);
    expect(await short.screen()).toEqual(["title", "text", "", "", "", ""]);
  });
});

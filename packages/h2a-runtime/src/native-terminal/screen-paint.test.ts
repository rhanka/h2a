import { describe, expect, it } from "vitest";
import { TerminalReplayBuffer } from "./replay-buffer.js";
import { renderTerminalScreen } from "./screen.js";
import {
  boundedTerminalPaint, composeScreenPaint, ScreenShadow, type ScreenFrame,
} from "@sentropic/cluster-mesh/workstation/terminal";
import { loadHeadlessTerminal } from "./headless-terminal.js";

const cols = 12, rows = 4;

async function capture(raw: string) {
  const shadow = new ScreenShadow(await loadHeadlessTerminal(), cols, rows);
  try {
    shadow.feed(1, raw);
    return await shadow.snapshot();
  } finally {
    shadow.dispose();
  }
}

function paint(frame: ScreenFrame, latestSeq = frame.seq) {
  return boundedTerminalPaint({ frame, latestSeq })!;
}

describe("Remote P1 bounded terminal paint", () => {
  it("matches a complete fixture after replay eviction, at K even when latestSeq advances", async () => {
    const replay = new TerminalReplayBuffer(10);
    const shadow = new ScreenShadow(await loadHeadlessTerminal(), cols, rows);
    const chunks = ["first\r\n", "loading", "\r\x1b[Kready"];
    try {
      for (const data of chunks) shadow.feed(replay.append(data).seq, data);
      const pending = shadow.snapshot();
      shadow.feed(replay.append("\x1b[?25l!").seq, "\x1b[?25l!");
      const frame = await pending;
      expect(replay.readAfter(0).gap).toBeTruthy();
      expect(frame.coverage).toBe("complete");
      const result = paint(frame, replay.latestSeq);
      expect(result).toMatchObject({ seq: 3, cols, rows, cursor: { x: 5, y: 1 } });
      expect(result.data).not.toContain("\x1b[?25l");
      expect(await renderTerminalScreen(result.data, cols, rows))
        .toBe(await renderTerminalScreen(chunks.join(""), cols, rows));
    } finally {
      shadow.dispose();
    }
  });

  it("restores the alternate screen, then the underlying normal cursor on exit", async () => {
    const raw = "shell> \x1b[?1049h\x1b[Hpanel\x1b[3;5H";
    const { data } = paint(await capture(raw));
    for (const next of ["!", "\x1b[?1049l!"]) {
      expect(await renderTerminalScreen(data + next, cols, rows)).toBe(await renderTerminalScreen(raw + next, cols, rows));
    }
  });

  it("preserves cell styles, hidden cursor, pen and an unfinished escape", async () => {
    const frame = await capture("\x1b[?25l\x1b[1;31mred\x1b[3");
    const { data } = paint(frame);
    expect(data).toContain("\x1b[0;1;31mred");
    expect(data).toContain("\x1b[?25l");
    expect(data.endsWith("\x1b[0;1;31m\x1b[?2026l\x1b[3")).toBe(true);
  });

  it("preserves UTF-8 wide and combining cells across a soft wrap", async () => {
    const raw = "1234567890界e\u0301té";
    const { data } = paint(await capture(raw));
    expect(data).toContain(raw);
    expect(await renderTerminalScreen(data, cols, rows)).toBe(await renderTerminalScreen(raw, cols, rows));
  });

  it("keeps the pending wrap when the next byte follows a full row", async () => {
    const raw = "123456789012";
    const { data } = paint(await capture(raw));
    expect(await renderTerminalScreen(data + "!", cols, rows)).toBe(await renderTerminalScreen(raw + "!", cols, rows));
  });

  it.each(["suffix", "empty"])("rejects a shadow rebuilt after eviction (%s)", async (kind) => {
    const shadow = new ScreenShadow(await loadHeadlessTerminal(), cols, rows);
    try {
      if (kind === "suffix") shadow.feed(2, "tail");
      shadow.feed(kind === "suffix" ? 2 : 1, "");
      shadow.feed(shadow.seq + 1, "more");
      const frame = await shadow.snapshot();
      expect(frame.coverage).toBe("partial");
      expect(paint(frame)).toBeUndefined();
    } finally {
      shadow.dispose();
    }
  });

  it("declines unknown coverage, invalid geometry and impossible sequence cursors", async () => {
    const frame = await capture("ok");
    const { coverage, ...legacy } = frame;
    expect(paint(legacy)).toBeUndefined();
    expect(paint({ ...frame, rows: Number.MAX_SAFE_INTEGER })).toBeUndefined();
    expect(paint({ ...frame, cursor: { x: cols, y: 0 } })).toBeUndefined();
    expect(paint(frame, 0)).toBeUndefined();
  });

  it("accepts exactly 512 KiB and refuses one more UTF-8 byte without truncation", async () => {
    const frame = await capture("x");
    const cap = 512 * 1024;
    const pad = "é".repeat(100) + "x".repeat(cap - Buffer.byteLength(composeScreenPaint(frame)) - 200);
    const padded = { ...frame, normal: [pad + frame.normal[0], ...frame.normal.slice(1)] };
    expect(Buffer.byteLength(paint(padded).data)).toBe(cap);
    expect(paint({ ...padded, tail: "\x1b" })).toBeUndefined();
  });

  it("declines incomplete row metadata and invalid region-relative cursor positions", async () => {
    const frame = await capture("ok");
    expect(paint({ ...frame, normalWrapped: [true] })).toBeUndefined();
    expect(paint({ ...frame, origin: true, scrollRegion: { top: 1, bottom: 3 } })).toBeUndefined();
    expect(paint({ ...frame, wrapPending: true })).toBeUndefined();
  });

  it("rejects a queued snapshot if the shadow breaks before capture", async () => {
    const Ctor = await loadHeadlessTerminal();
    class FailingTerminal extends Ctor {
      override write(data: string, callback?: () => void) {
        if (data === "fail") throw new Error("queue overflow");
        super.write(data, callback);
      }
    }
    const shadow = new ScreenShadow(FailingTerminal, cols, rows);
    try {
      shadow.feed(1, "first");
      const pending = shadow.snapshot();
      shadow.feed(2, "fail");
      expect(shadow.broken).toBe(true);
      await expect(pending).rejects.toThrow("broken");
      await expect(shadow.snapshot()).rejects.toThrow("broken");
    } finally {
      shadow.dispose();
    }
  });
});

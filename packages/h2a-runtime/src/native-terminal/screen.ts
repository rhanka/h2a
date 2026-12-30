import { redactCrashText } from "../crash-log.js";

export function renderTerminalLastLine(raw: string, gap = false): Promise<string> {
  // Redact credentials spanning more than one row before the renderer
  // discards any of those rows. The caller also redacts the rendered line.
  let redacted = redactCrashText(raw, raw.length, true);
  if (gap) {
    // The first retained line may start inside a credential lost to the gap.
    const firstNewline = redacted.indexOf("\n");
    redacted = firstNewline === -1 ? "" : redacted.slice(firstNewline + 1);
  }
  return redacted ? renderTerminalScreen(redacted, undefined, undefined, true) : Promise.resolve("");
}

/** Replay cursor moves/erasures before inspecting the current visible screen. */
export async function renderTerminalScreen(raw: string, cols = 160, rows = 48, lastLineOnly = false): Promise<string> {
  const { default: xterm } = await import("@xterm/headless");
  const terminal = new xterm.Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  try {
    await new Promise<void>(resolve => terminal.write(raw, resolve));
    const buffer = terminal.buffer.active;
    if (lastLineOnly) {
      let text = "";
      for (let row = terminal.rows - 1; row >= 0; row--) {
        const line = buffer.getLine(buffer.viewportY + row);
        if (!line) return "";
        const part = line.translateToString(true);
        if (!text && !part.trim()) continue;
        text = part + text;
        if (!line.isWrapped) return text;
      }
      // The start of the last logical line has scrolled out of the buffer.
      return "";
    }
    const lines: string[] = [];
    for (let row = 0; row < terminal.rows; row++) {
      lines.push(buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "");
    }
    return lines.join("\n");
  } finally {
    terminal.dispose();
  }
}

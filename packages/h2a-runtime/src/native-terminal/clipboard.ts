/**
 * Local clipboard tools for the pane selection (copy/scroll fix).
 *
 * A pane selection is always written with OSC 52, which many terminals honour
 * (kitty, foot, WezTerm, Alacritty, iTerm2, Windows Terminal, tmux). Some do
 * not (VTE-based terminals such as GNOME Terminal), so when the station runs
 * on a desktop session the text is also handed to the usual local tool:
 * `wl-copy` under Wayland, `xclip` or `xsel` under X11. Never a shell; a
 * missing tool is simply skipped.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

type Command = readonly [string, readonly string[]];

export type ClipboardTools = Readonly<{
  /** Commands fed the text on stdin: clipboard, then primary selection. */
  copy: readonly Command[];
  /** Command printing the primary selection. */
  readPrimary: Command;
}>;

function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Tools available for this environment, or `undefined` (no desktop, none installed). */
export function localClipboardTools(env: NodeJS.ProcessEnv = process.env): ClipboardTools | undefined {
  if (env.WAYLAND_DISPLAY) {
    const copy = onPath("wl-copy", env);
    const paste = onPath("wl-paste", env);
    if (copy && paste) {
      return {
        copy: [[copy, []], [copy, ["--primary"]]],
        readPrimary: [paste, ["--primary", "--no-newline"]],
      };
    }
  }
  if (env.DISPLAY) {
    const xclip = onPath("xclip", env);
    if (xclip) {
      return {
        copy: [[xclip, ["-selection", "clipboard"]], [xclip, ["-selection", "primary"]]],
        readPrimary: [xclip, ["-o", "-selection", "primary"]],
      };
    }
    const xsel = onPath("xsel", env);
    if (xsel) {
      return {
        copy: [[xsel, ["--clipboard", "--input"]], [xsel, ["--primary", "--input"]]],
        readPrimary: [xsel, ["--primary", "--output"]],
      };
    }
  }
  return undefined;
}

/** Hand `text` to the local clipboard and primary selection; never throws. */
export function copyWithLocalTools(text: string, tools = localClipboardTools()): void {
  if (!tools) return;
  for (const [cmd, args] of tools.copy) {
    try {
      const child = spawn(cmd, [...args], { stdio: ["pipe", "ignore", "ignore"], detached: true });
      child.on("error", () => {});
      child.stdin?.on("error", () => {});
      child.stdin?.end(text);
      child.unref();
    } catch {
      /* a missing or failing tool is skipped */
    }
  }
}

/** Primary selection text (bounded in time and size), or `undefined`. */
export function readPrimaryWithLocalTools(
  tools = localClipboardTools(),
  timeoutMs = 1_000,
  maxBytes = 1024 * 1024,
): Promise<string | undefined> {
  if (!tools) return Promise.resolve(undefined);
  const [cmd, args] = tools.readPrimary;
  return new Promise((resolve) => {
    let done = false;
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (value: string | undefined): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, [...args], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve(undefined);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(undefined);
    }, timeoutMs);
    child.on("error", () => finish(undefined));
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        child.kill();
        finish(undefined);
        return;
      }
      chunks.push(chunk);
    });
    child.on("close", (code) => {
      finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : undefined);
    });
  });
}

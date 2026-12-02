/**
 * Opening a link clicked in the session zone (pane link fix).
 *
 * The URL comes from session output, so it is untrusted: only `http`,
 * `https` and local `file` URLs are opened, without credentials, controls or
 * excessive length, and the opener receives it as ONE argument of a fixed
 * argv (`xdg-open <url>`, `open <url>` on macOS). Never a shell.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";

import { MAX_LINK_LENGTH } from "./session-links.js";

export type LinkSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => Pick<ChildProcess, "on" | "unref">;

const ALLOWED = new Set(["http:", "https:", "file:"]);

/**
 * The URL to open, normalized, or `undefined` when it is refused: another
 * scheme, credentials, a remote `file` host, controls, or too long.
 */
export function validateLinkTarget(raw: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (raw.length === 0 || raw.length > MAX_LINK_LENGTH || /[\x00-\x20\x7f-\x9f]/.test(raw)) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (!ALLOWED.has(url.protocol)) return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.protocol === "file:") {
    if (url.hostname !== "" && url.hostname !== "localhost") return undefined;
  } else if (url.hostname === "") {
    return undefined;
  }
  const href = url.href;
  return href.length <= MAX_LINK_LENGTH && !href.startsWith("-") ? href : undefined;
}

/** The opener and its argv for `platform`; the URL is always exactly one argument. */
export function linkOpenerCommand(
  platform: NodeJS.Platform,
  url: string,
): { command: string; args: readonly string[] } {
  if (platform === "darwin") return { command: "open", args: [url] };
  return { command: "xdg-open", args: [url] };
}

/**
 * Open a validated link, detached, output ignored; false when the URL is
 * refused or no opener could be started. Never throws.
 */
export function openLinkTarget(
  raw: string,
  opts: { platform?: NodeJS.Platform; spawn?: LinkSpawn } = {},
): boolean {
  const url = validateLinkTarget(raw);
  if (url === undefined) return false;
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return false;
  const { command, args } = linkOpenerCommand(platform, url);
  const spawn: LinkSpawn = opts.spawn ?? nodeSpawn;
  try {
    const child = spawn(command, [...args], { detached: true, stdio: "ignore", shell: false });
    // A missing opener reports asynchronously: never crash the station for it.
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Opening a link clicked in the session zone (pane link fix).
 *
 * The URL comes from session output, so it is untrusted: only `http`,
 * `https` and local `file` URLs are opened, without credentials, controls or
 * excessive length, and the opener receives it as ONE argument of a fixed
 * argv (`xdg-open <url>`, `open <url>` on macOS). Never a shell.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";

import { validateLinkTarget } from "@sentropic/cluster-mesh/workstation/terminal";

export { validateLinkTarget } from "@sentropic/cluster-mesh/workstation/terminal";

export type LinkSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => Pick<ChildProcess, "on" | "unref">;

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

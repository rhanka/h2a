import { execFile, execFileSync } from "node:child_process";
import { SESSION_CLASS_ENV } from "./session-class.js";

const systemctl = "systemctl";
const args = ["--user", "show-environment"];
const options = {
  encoding: "utf8",
  shell: false,
  timeout: 300,
  killSignal: "SIGKILL",
  maxBuffer: 1024 * 1024,
} as const;
type Runner = () => string | Promise<string>;

function readDisplayEnvironment(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(systemctl, args, options, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function applyDisplayAssignments(env: NodeJS.ProcessEnv, output: string): void {
  const assignments = new Map<string, string | undefined>();
  for (const line of output.split("\n")) {
    const match = /^(WAYLAND_DISPLAY|DISPLAY|XAUTHORITY)=([\s\S]*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const raw = match[2]!;
    if (assignments.has(key)) {
      assignments.set(key, undefined);
      continue;
    }
    // systemctl uses ANSI-C quotes for values that require shell quoting.
    // Only decode escaped quotes and backslashes. Control escapes are invalid.
    if (/[\p{Cc}\p{Zl}\p{Zp}\uFFFD]/u.test(raw)) {
      assignments.set(key, undefined);
      continue;
    }
    let value: string | undefined = raw;
    if (raw.startsWith("$'")) {
      value = /^\$'((?:[^'\\]|\\['\\])*)'$/.exec(raw)?.[1]?.replace(/\\(['\\])/g, "$1");
    } else if (/['"\\]/.test(raw)) {
      value = undefined;
    }
    assignments.set(key, value);
  }
  for (const [key, value] of assignments) {
    if (value !== undefined) env[key] = value;
  }
}

/** Refresh a disposable child environment or overlay immediately before launch. */
export function refreshInteractiveDisplayEnv(
  env: NodeJS.ProcessEnv,
  interactive: boolean,
  {
    sync = false,
    platform = process.platform,
    launcherEnv = process.env,
    run = sync
      ? () => execFileSync(systemctl, args, options)
      : readDisplayEnvironment,
  }: { sync?: boolean; platform?: NodeJS.Platform; launcherEnv?: NodeJS.ProcessEnv; run?: Runner } = {},
): void | Promise<void> {
  if (!interactive || platform !== "linux" || launcherEnv[SESSION_CLASS_ENV] === "background" ||
      launcherEnv.SSH_CONNECTION || launcherEnv.SSH_CLIENT || launcherEnv.SSH_TTY) return;
  try {
    const output = run();
    if (typeof output === "string") {
      applyDisplayAssignments(env, output);
      return;
    }
    return output.then((stdout) => applyDisplayAssignments(env, stdout), () => {});
  } catch {
    // Desktop access is optional, including when the user manager is unavailable.
  }
}

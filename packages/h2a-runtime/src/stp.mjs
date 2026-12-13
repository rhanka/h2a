import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { constants } from "node:os";
import { resolve, sep } from "node:path";
import { isatty } from "node:tty";
import { fileURLToPath } from "node:url";
const commands = new Map([
  ["app", "@sentropic/build-cli"],
  ["surface", null],
  ["focus", "@sentropic/focus/cli"],
  ["agent-stats", "@sentropic/agent-stats/cli"],
  ["design", "@sentropic/design-system-skills/cli"],
  ["h2a", null],
  ["knowledge", "@sentropic/graphify/cli"],
  ["remote", "sentropic-remote/cli"],
  ["track", "@sentropic/track/cli"],
  ["report", "@sentropic/track/cli"],
]);
const help = `Usage: stp [-c | -r [id] | --help | --version]
       stp <command> [args...]

  -c          Continue the latest session
  -r [id]     Select a session or resume the given session
  -h, --help  Show this help
  --version   Show the launcher version

Commands: ${[...commands.keys()].join(", ")}
Run stp <command> --help for command-specific help.`;

async function delegate(argv, entry, expected) {
  const root = realpathSync(fileURLToPath(new URL("..", entry())));
  const { name, version, bin } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  if (name !== "@sentropic/h2a" || version !== expected)
    throw new Error(`incompatible h2a installation: expected @sentropic/h2a@${expected}, found ${name}@${version}`);
  const executable = realpathSync(resolve(root, bin.h2a));
  if (!executable.startsWith(root + sep)) throw new Error("h2a binary is outside the installed package");
  if (!statSync(executable).isFile()) throw new Error("h2a binary is not a file");
  const posix = process.platform !== "win32";
  if (posix && [0, 1, 2].some(isatty)) {
    // Keep the foreground process group and let the terminal deliver signals directly.
    process.execve?.(process.execPath, [process.execPath, executable, ...argv], process.env);
    throw new Error("could not execute the installed h2a binary in the terminal (process.execve required)");
  }
  const child = spawn(process.execPath, [executable, ...argv], { stdio: "inherit", detached: posix });
  const signals = ["SIGINT", "SIGTERM"];
  const pending = new Set(signals);
  const forward = signal => {
    if (pending.delete(signal) && child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  for (const name of signals) process.on(name, forward);
  const [code, signal] = await once(child, "close").finally(() => {
    for (const name of signals) process.removeListener(name, forward);
  });
  if (!signal) return code;
  if (posix) process.kill(process.pid, signal);
  return 128 + constants.signals[signal];
}

/** @param {string[]} argv */
export async function runStp(argv, {
  version, expected = version, entry, importer,
  log = console.log, error = console.error,
  credential = () => Boolean(process.env.STP_SESSION_TOKEN?.trim()),
  terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  session = () => { error("stp: interactive sessions are unavailable in this local increment."); return 1; },
}) {
  const [first, ...rest] = argv;
  if (first === "--version") { log(`stp ${version}`); return 0; }
  if (first === "--help" || first === "-h") { log(help); return 0; }
  if (commands.has(first)) {
    try {
      if (first === "h2a") return await delegate(rest, entry, expected);
      const specifier = commands.get(first);
      if (!specifier) throw new Error("handler unavailable in this local increment");
      const mod = await importer(specifier);
      const run = first === "app" ? mod.runAppCli : mod.run;
      if (typeof run !== "function") throw new Error(`${specifier} does not export a CLI handler`);
      return await run(first === "report" ? ["report", ...rest] : rest);
    } catch (cause) {
      error(`stp ${first}: ${cause.message}`);
      return 1;
    }
  }
  if (first !== "-c" && first !== "-r" && first !== undefined) {
    error(`stp: syntax error: unexpected argument ${JSON.stringify(first)}. Run stp --help.`);
    return 2;
  }
  const message = !credential() ? "Set STP_SESSION_TOKEN to configure a local session credential."
    : terminal ? null : "an interactive terminal is required.";
  if (message && first === undefined) { log(message[0].toUpperCase() + message.slice(1)); log(help); return 0; }
  if (message) { error(`stp: ${message}`); return 1; }
  if (first === "-c") return session({ mode: "continue" });
  if (first === "-r") return session(rest.length ? { mode: "resume", id: rest[0] } : { mode: "resume" });
  return session({ mode: "new" });
}

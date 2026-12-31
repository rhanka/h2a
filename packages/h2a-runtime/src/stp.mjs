import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { constants } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { isatty } from "node:tty";
import { fileURLToPath } from "node:url";

const TERMINAL_PACKAGE = "@sentropic/cluster-mesh";
const TERMINAL_COMMAND = "cluster-mesh-stp";
const commands = new Map([
  ["app", "@sentropic/build-cli"],
  ["surface", null],
  ["focus", "@sentropic/focus/cli"],
  ["agent-stats", "@sentropic/agent-stats/cli"],
  ["design", "@sentropic/design-system-skills/cli"],
  ["h2a", null],
  ["knowledge", "@sentropic/engram/cli"],
  ["remote", "sentropic-remote/cli"],
  ["track", "@sentropic/track/cli"],
  ["report", "@sentropic/track/cli"],
]);
const help = `Usage: stp [options]
       stp <command> [args...]

  (no option)        Start the terminal agent in this folder
  -c, --continue     Continue the latest session
  -r, --resume [id]  Select a session or resume the given session
  -p, --print TEXT   Ask once and print the answer
  -h, --help         Show this help
  --version          Show the launcher version

Commands: ${[...commands.keys()].join(", ")}
Run stp <command> --help for command-specific help.
Everything else is read by ${TERMINAL_COMMAND}, the terminal agent of ${TERMINAL_PACKAGE}.`;

async function delegate(argv, entry, expected) {
  const root = realpathSync(fileURLToPath(new URL("..", entry())));
  const { name, version, bin } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  if (name !== "@sentropic/h2a" || version !== expected)
    throw new Error(`incompatible h2a installation: expected @sentropic/h2a@${expected}, found ${name}@${version}`);
  const executable = realpathSync(resolve(root, bin.h2a));
  if (!executable.startsWith(root + sep)) throw new Error("h2a binary is outside the installed package");
  if (!statSync(executable).isFile()) throw new Error("h2a binary is not a file");
  return run(executable, argv);
}

/** cluster-mesh does not export this command nor its manifest: climb from an exported file, then read `bin`. */
function terminalExecutable(mesh) {
  let directory = dirname(realpathSync(fileURLToPath(mesh())));
  for (;;) {
    let manifest;
    try { manifest = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8")); }
    catch (cause) { if (cause.code !== "ENOENT") throw cause; }
    if (manifest?.name === TERMINAL_PACKAGE) {
      const bin = manifest.bin?.[TERMINAL_COMMAND];
      if (!bin) throw new Error(`${TERMINAL_PACKAGE} ${manifest.version} has no ${TERMINAL_COMMAND} command`);
      return realpathSync(resolve(directory, bin));
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`${TERMINAL_PACKAGE} was not found`);
    directory = parent;
  }
}

async function run(executable, argv) {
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
  mesh = () => import.meta.resolve(TERMINAL_PACKAGE),
  session = args => run(terminalExecutable(mesh), args),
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
      const handler = first === "app" ? mod.runAppCli : mod.run;
      if (typeof handler !== "function") throw new Error(`${specifier} does not export a CLI handler`);
      return await handler(first === "report" ? ["report", ...rest] : rest);
    } catch (cause) {
      error(`stp ${first}: ${cause.message}`);
      return 1;
    }
  }
  // Every other argument list belongs to the terminal agent, unchanged: it reads, checks and reports it.
  try {
    return await session([...argv]);
  } catch (cause) {
    error(`stp: ${cause.message}`);
    return 1;
  }
}

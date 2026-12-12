import manifest from "../package.json" with { type: "json" };

const commands = new Map([
  ["app", "@sentropic/build-cli"],
  ["surface", null],
  ["focus", "@sentropic/focus/cli"],
  ["agent-stats", "@sentropic/agent-stats/cli"],
  ["design", "@sentropic/design-system-skills/cli"],
  ["h2a", new URL("./cli-adapter.js", import.meta.url).href],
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

const setup = "Set STP_SESSION_TOKEN to configure a local session credential.";

async function runCommand(name, specifier, argv, importer, error) {
  try {
    if (specifier === null) throw new Error("handler unavailable in this local increment");
    const mod = await importer(specifier);
    const run = name === "app" ? mod.runAppCli : mod.run;
    if (typeof run !== "function") throw new Error(`${specifier} does not export a CLI handler`);
    return await run(name === "report" ? ["report", ...argv] : argv);
  } catch (cause) {
    error(`stp ${name}: ${cause.message}`);
    return 1;
  }
}

export async function runStp(argv, {
  version = manifest.version,
  log = console.log,
  error = console.error,
  importer = specifier => import(specifier),
  credential = () => Boolean(process.env.STP_SESSION_TOKEN?.trim()),
  terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  session = () => { error("stp: interactive sessions are unavailable in this local increment."); return 1; },
} = {}) {
  const [first, ...rest] = argv;
  if (first === "--help" || first === "-h") {
    log(help);
    return 0;
  }
  if (first === "--version") {
    log(`stp ${version}`);
    return 0;
  }
  if (commands.has(first)) return runCommand(first, commands.get(first), rest, importer, error);
  if (first !== "-c" && first !== "-r" && first !== undefined) {
    error(`stp: syntax error: unexpected argument ${JSON.stringify(first)}. Run stp --help.`);
    return 2;
  }

  const configured = credential();
  if (!configured || !terminal) {
    if (first === undefined) {
      log(configured ? "An interactive terminal is required." : setup);
      log(help);
      return 0;
    }
    error(`stp: ${configured ? "an interactive terminal is required." : setup}`);
    return 1;
  }

  if (first === "-c") return session({ mode: "continue" });
  if (first === "-r") return session(rest.length ? { mode: "resume", id: rest[0] } : { mode: "resume" });
  return session({ mode: "new" });
}

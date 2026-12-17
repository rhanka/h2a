import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { constants } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { isatty } from "node:tty";
import { fileURLToPath } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { COMMAND_INVENTORY, FEDERATION_MANIFEST } from "./inventory.mjs";
import { runSurfaceCli } from "./surface-cli.mjs";
import { SurfaceBuildError, buildSurface, nodeProcessRunner } from "./surface/build.mjs";
import { ManifestValidationError, parseAnalysisSurfaceManifest } from "./surface/manifest.mjs";

export {
  COMMAND_INVENTORY,
  FEDERATION_MANIFEST,
  ManifestValidationError,
  SurfaceBuildError,
  buildSurface,
  nodeProcessRunner,
  parseAnalysisSurfaceManifest,
  runSurfaceCli,
};

export const CLI_VERSION = manifest.version;
const ABSENCE = new Set(["ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"]);
const BY_NAME = new Map(COMMAND_INVENTORY.map((e) => [e.name, e]));
const REPORTED = new WeakSet();

function reportOnce(error, message, err) {
  error(message);
  if (err && (typeof err === "object" || typeof err === "function")) REPORTED.add(err);
  return err;
}

export class DuplicateSubcommandError extends Error {
  constructor(name) {
    super(`Subcommand "${name}" is already registered.`);
    this.name = "DuplicateSubcommandError";
    this.subcommand = name;
  }
}

export class InvalidSubcommandError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidSubcommandError";
  }
}

export class DuplicateVerbError extends Error {
  constructor(verb) {
    super(`Verb "${verb}" is already registered.`);
    this.name = "DuplicateVerbError";
    this.verb = verb;
  }
}

export const sentropicCliCommandIntentAdapter = Object.freeze({
  runnerId: "sentropic-cli",
  source: "@sentropic/cli",
  parseIntent(argv) {
    return { runnerId: this.runnerId, source: this.source, argv: [...argv] };
  },
});

export class SubcommandRegistry {
  #m = new Map();
  register(s) {
    if (typeof s.name !== "string" || !s.name.trim() || /\s/.test(s.name)) {
      throw new InvalidSubcommandError(`Invalid subcommand name: ${JSON.stringify(s.name)}.`);
    }
    if (typeof s.summary !== "string" || !s.summary.trim() || typeof s.version !== "string" || !s.version.trim() || typeof s.run !== "function") {
      throw new InvalidSubcommandError(`Subcommand "${s.name}" requires non-empty summary, version, and run().`);
    }
    if (this.#m.has(s.name)) throw new DuplicateSubcommandError(s.name);
    this.#m.set(s.name, s);
    return this;
  }
  get(n) { return this.#m.get(n); }
  has(n) { return this.#m.has(n); }
  list() { return [...this.#m.values()].sort((a, b) => a.name.localeCompare(b.name)); }
}

export class VerbRegistry {
  #m = new Map();
  register(b) {
    if (typeof b.verb !== "string" || !b.verb.trim() || typeof b.ownerCli !== "string" || !b.ownerCli.trim()) {
      throw new TypeError("VerbBinding requires non-empty verb and ownerCli.");
    }
    if (this.#m.has(b.verb)) throw new DuplicateVerbError(b.verb);
    this.#m.set(b.verb, b);
    return this;
  }
  get(v) { return this.#m.get(v); }
  list() { return [...this.#m.values()].sort((a, b) => a.verb.localeCompare(b.verb)); }
}

function findPkgRoot(url) {
  let d = dirname(fileURLToPath(url));
  while (!existsSync(resolve(d, "package.json"))) {
    const p = dirname(d);
    if (p === d) throw new Error(`Missing package.json for ${url}`);
    d = p;
  }
  return realpathSync(d);
}

export async function delegateH2a(argv, entry, expected) {
  const root = findPkgRoot(entry());
  const { name, version, bin } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  if (name !== "@sentropic/h2a" || (expected && version !== expected)) {
    throw new Error(`incompatible h2a installation: expected @sentropic/h2a@${expected}, found ${name}@${version}`);
  }
  const exe = realpathSync(resolve(root, bin.h2a));
  const posix = process.platform !== "win32";
  if (!exe.startsWith(root + sep)) throw new Error("h2a binary is outside the installed package");
  if (!statSync(exe).isFile()) throw new Error("h2a binary is not a file");
  if (posix && [0, 1, 2].some(isatty)) {
    if (typeof process.execve === "function") {
      process.execve(process.execPath, [process.execPath, exe, ...argv], process.env);
    }
    throw new Error("could not execute the installed h2a binary in the terminal (Node >=22.15.0 with process.execve required)");
  }
  const child = spawn(process.execPath, [exe, ...argv], { stdio: "inherit", detached: posix });
  const sigs = ["SIGINT", "SIGTERM"];
  const pending = new Set(sigs);
  const fwd = (s) => {
    if (pending.delete(s) && child.exitCode === null && child.signalCode === null) child.kill(s);
  };
  for (const s of sigs) process.on(s, fwd);
  const [code, signal] = await once(child, "close").finally(() => {
    for (const s of sigs) process.removeListener(s, fwd);
  });
  return !signal ? code : posix ? (process.kill(process.pid, signal), 128 + constants.signals[signal]) : 128 + constants.signals[signal];
}

async function registerOptional(registry, label, name, summary, spec, deps = {}, rk = "run", vk = "version") {
  const error = deps.error ?? console.error;
  const importer = deps.importer ?? ((s) => import(s));
  const resolver = deps.resolver ?? (deps.importer ? null : (s) => import.meta.resolve(s));
  let target = spec;
  if (resolver) {
    try {
      target = await resolver(spec);
    } catch (e) {
      if (ABSENCE.has(e?.code ?? "")) return;
      throw reportOnce(error, `[stp ${label}] Failed to resolve "${name}" (${spec}): ${String(e)}`, e);
    }
  }
  let mod;
  try {
    mod = await importer(target);
  } catch (e) {
    if (!resolver && ABSENCE.has(e?.code ?? "")) return;
    throw reportOnce(error, `[stp ${label}] Failed to load "${name}" (${spec}): ${String(e)}`, e);
  }
  if (!mod || typeof mod !== "object" || typeof mod[rk] !== "function" || typeof mod[vk] !== "string") {
    const e = new Error(`Module "${spec}" does not export { ${rk}: function, ${vk}: string }.`);
    throw reportOnce(error, `[stp ${label}] Invalid shape for "${name}" (${spec}): ${e.message}`, e);
  }
  try {
    registry.register({ name, summary, version: mod[vk], run: (a) => mod[rk](a) });
  } catch (e) {
    throw reportOnce(error, `[stp ${label}] Registration failed for "${name}" (${spec}): ${String(e)}`, e);
  }
}

export const tryRegisterApp = (r, d = {}) =>
  registerOptional(r, "app", "app", "Scaffold and operate a runnable @sentropic chat application (init, doctor).", "@sentropic/build-cli", d, "runAppCli", "BUILD_CLI_VERSION");

export const tryRegisterFocus = (r, d = {}) =>
  registerOptional(r, "focus", "focus", "Render a track decision dossier (read-only): stp focus <id> [--format terminal|md|html].", "@sentropic/focus/cli", d);

export async function loadFederatedSubcommands(registry, deps = {}) {
  const error = deps.error ?? console.error;
  for (const e of FEDERATION_MANIFEST) {
    if (e.name === "h2a" && typeof deps.h2aEntry === "function") {
      let entryUrl = null;
      try {
        entryUrl = deps.h2aEntry();
      } catch (err) {
        if (!ABSENCE.has(err?.code ?? "")) {
          throw reportOnce(error, `[stp federation] Failed to resolve "h2a" (@sentropic/h2a): ${String(err)}`, err);
        }
      }
      if (entryUrl) {
        try {
          const root = findPkgRoot(entryUrl);
          const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
          const version = typeof pkg?.version === "string" && pkg.version ? pkg.version : "unknown";
          registry.register({
            name: "h2a",
            summary: e.summary,
            version,
            run: async (a) => {
              try {
                return await delegateH2a(a, deps.h2aEntry, deps.expectedH2a);
              } catch (c) {
                error(`stp h2a: ${c instanceof Error ? c.message : String(c)}`);
                return 1;
              }
            },
          });
        } catch (err) {
          throw reportOnce(error, `[stp federation] Failed to load "h2a" (@sentropic/h2a): ${String(err)}`, err);
        }
        continue;
      }
    }
    await registerOptional(registry, "federation", e.name, e.summary, e.importSpecifier, deps);
  }
}

export function runCommandsInventory(argv, { version = CLI_VERSION, log = console.log } = {}) {
  if (argv.includes("--help") || argv.includes("-h")) return (log("Usage: stp commands [--json]"), 0);
  if (argv.includes("--json")) return (log(JSON.stringify({ cliVersion: version, commands: COMMAND_INVENTORY }, null, 2)), 0);
  const nw = Math.max(...COMMAND_INVENTORY.map((c) => c.name.length));
  const sw = Math.max(...COMMAND_INVENTORY.map((c) => c.status.length));
  const lines = [
    "stp command compatibility inventory (0.5.0 -> CLI1..CLI6)",
    "",
    ...COMMAND_INVENTORY.map((c) => `  ${c.name.padEnd(nw)}  ${c.status.padEnd(sw)}  ${(c.targetLot ?? "-").padEnd(4)}  ${c.reason}`),
  ];
  log(lines.join("\n"));
  return 0;
}

export async function runCli(argv, registry, deps = {}) {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const version = deps.version ?? CLI_VERSION;
  const [first, ...rest] = argv;
  if (first === "chat" || (first === undefined && (deps.stdin ?? process.stdin).isTTY)) {
    if (rest.length === 1 && ["--help", "-h"].includes(rest[0])) {
      log("Usage: stp chat [--model ID]\nEnter one prompt per line. Use /help, /clear or /exit.");
      return 0;
    }
    const { runChat } = await import("./agent/chat.mjs");
    return runChat(rest, { ...deps, log, error });
  }
  if (first === undefined || first === "--help" || first === "-h") {
    const subs = registry.list();
    const w = subs.length ? Math.max(...subs.map((s) => s.name.length)) : 0;
    const lines = [
      "stp — the Sentropic umbrella CLI (alias: sentropic)",
      "",
      "Usage:",
      "  stp <subcommand> [args...]",
      "  stp commands [--json]     Show historical and planned command inventory",
      "  stp --version | -v        Print the CLI version and registered subcommand versions",
      "  stp --help | -h           Show this help",
      "  stp chat [--model ID]    Chat one line at a time (default on a terminal)",
      "  stp -p TEXT [--model ID]  Ask the local gateway once (--prompt TEXT or -p - for stdin)",
      "",
      "Subcommands:",
      ...(subs.length ? subs.map((s) => `  ${s.name.padEnd(w)}  ${s.summary}`) : ["  (none registered)"]),
      "",
      "Run `stp <subcommand> --help` for subcommand-specific help.",
    ];
    log(lines.join("\n"));
    return 0;
  }
  if (first === "--version" || first === "-v") {
    log([`stp ${version}`, ...registry.list().map((s) => `  ${s.name} ${s.version}`)].join("\n"));
    return 0;
  }
  if (first === "-p" || /^--(prompt|model)(=|$)/.test(first)) {
    const { runPrompt } = await import("./agent/prompt.mjs");
    return runPrompt(argv, { ...deps, log, error });
  }
  if (registry.has(first)) return registry.get(first).run(rest);
  const b = deps.verbRegistry?.get(first);
  if (b && registry.has(b.ownerCli)) return registry.get(b.ownerCli).run([...b.ownerArgv, ...rest]);
  const item = BY_NAME.get(first);
  if (item?.status === "planned") {
    error(`Subcommand "${first}" is not implemented yet (planned in ${item.targetLot}). ${item.reason}`);
    return 1;
  }
  if (item?.status === "removed") {
    error(`Subcommand "${first}" was removed. ${item.reason}`);
    return 1;
  }
  error(`Unknown subcommand: ${first}. Available subcommands: ${registry.list().map((s) => s.name).join(", ") || "(none)"}. Run \`stp --help\`.`);
  return 1;
}

export async function runBin(argv, options = {}) {
  const version = options.version ?? CLI_VERSION;
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  const registry = new SubcommandRegistry()
    .register({
      name: "commands",
      summary: "Show the historical and planned command compatibility inventory.",
      version,
      run: async (a) => runCommandsInventory(a, { version, log }),
    })
    .register({
      name: "surface",
      summary: "Build multi-repo analysis surfaces from graphify graph.json files.",
      version,
      run: async (a) => runSurfaceCli(a, { log, error }),
    });
  try {
    await tryRegisterApp(registry, options);
    await tryRegisterFocus(registry, options);
    await loadFederatedSubcommands(registry, options);
  } catch (err) {
    if (!err || (typeof err !== "object" && typeof err !== "function") || !REPORTED.has(err)) {
      error(`[stp] Startup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 1;
  }
  return runCli(argv, registry, {
    ...options,
    log,
    error,
    version,
    verbRegistry: new VerbRegistry().register({ verb: "report", ownerCli: "track", ownerArgv: ["report"], note: "equiv: stp track report" }),
  });
}

import { assertWorkPath, scopedLaunchEnv, scopedMkdtemp } from "./scoped-temp.mjs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { cageEngineEnvArgs, compileCageEngineSockets, writeCageEngineShims, type CageEngineSocketPlan } from "./cage-compiler.js";
import { builtinCagePolicy } from "./cage-policies.js";

const BWRAP = "/usr/bin/bwrap";
const PROBE_TIMEOUT_MS = 3_000;
export const MUSE_SANDBOX_VIOLATION = "muse-sandbox-violation";
export const MUSE_OUTER_FAILURE = "muse-outer-isolation-failed";
export const MUSE_OUTER_CONTROL = "h2a.muse.outer.control";

const forbidden = new Set([
  "--disable-sandbox", "--disable-approval", "--yolo", "--sandbox", "--no-sandbox", "--isolation",
  "--outer-isolation", "--no-isolation", "--no-outer-isolation",
  "--disable-isolation", "--disable-outer-isolation", "--sandbox-network",
]);

export function museIsolationOverride(args: readonly string[]): boolean {
  return args.some(arg => forbidden.has(arg.split("=", 1)[0]!));
}

/**
 * Muse parses every option that precedes the `exec` subcommand as a top-level
 * TUI option: `muse --model m exec --json` exits 2 with "invalid TUI options:
 * unexpected argument '--json'" (measured on Muse 1.4.25). A headless argv
 * therefore leads with `exec` and carries every option after it. Refuse an
 * argv that puts an option before `exec`, or that carries `--json` without
 * `exec`, instead of letting Muse fall back to its interactive parser.
 */
export function assertMuseExecArgv(args: readonly string[]): void {
  const execAt = args.indexOf("exec");
  const leading = execAt < 0 ? args : args.slice(0, execAt);
  if ((execAt < 0 && args.includes("--json")) || (execAt >= 0 && leading.some(arg => arg.startsWith("-")))) {
    throw new Error("Muse headless options must follow the exec subcommand");
  }
}

/** Argv of Muse inside the verified outer isolation: Muse's own sandbox is disabled, after `exec`. */
export function museOuterChildArgv(args: readonly string[]): string[] {
  assertMuseExecArgv(args);
  return [...args, "--disable-sandbox"];
}

/** Validate before the launcher creates or retires files, and again in the supervisor. */
export function assertMuseRunDirectory(workspace: string, runDir: string): void {
  assertWorkPath(runDir);
  if (dirname(runDir) !== join(workspace, ".h2a", "runs")) {
    throw new Error("Muse run directory must be inside the workspace run registry");
  }
  for (const path of [join(workspace, ".h2a"), dirname(runDir), runDir]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("Muse run directory must not traverse a symlink or file");
  }
}

function executable(paths: string[]): string | undefined {
  return paths.find(path => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** The Muse startup check reaches bwrap setup but does not exercise child-side RTM_NEWADDR. */
export function probeMuseSandbox(): string | undefined {
  if (process.platform !== "linux") return undefined;
  const ip = executable(["/usr/sbin/ip", "/usr/bin/ip", "/sbin/ip", "/bin/ip"]);
  if (!ip) return "Muse sandbox unavailable to h2a: child-side loopback probe requires iproute2";
  const probe = spawnSync(BWRAP, [
    "--unshare-user", "--unshare-net", "--cap-add", "CAP_NET_ADMIN", "--ro-bind", "/", "/",
    "--tmpfs", "/tmp", "--die-with-parent", "--", ip, "address", "add", "127.0.0.2/8", "dev", "lo",
  ], {
    cwd: "/", env: { ...process.env, ...scopedLaunchEnv(process.env, process.cwd(), "muse-probe") },
    encoding: "utf8", stdio: ["ignore", "ignore", "pipe"],
    timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 8_192,
  });
  if (probe.status === 0) return undefined;
  const detail = (probe.error as NodeJS.ErrnoException | undefined)?.code ?? probe.stderr.trim().slice(0, 400);
  return `Muse sandbox unavailable on this host: child-side loopback probe failed (RTM_NEWADDR${detail ? `: ${detail}` : ""})`;
}

type Bind = { source?: string; target: string; mode: "ro" | "rw" | "tmpfs" | "dev" | "proc" };

export type MuseIsolation = {
  isolation: "muse" | "h2a-outer";
  isolationReason: string;
  isolationBinds: Bind[];
  isolationNetwork?: "host-shared";
  isolationArgvHash?: string;
  isolationVerified?: boolean;
  museVersion?: string;
};

type OuterLaunch = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  trace: MuseIsolation;
  dispose(): void;
};

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}

function overlaps(a: string, b: string): boolean {
  return contains(a, b) || contains(b, a);
}

const PROTECTED_ROOTS = ["/tmp", "/proc", "/dev", "/sys", "/run", "/etc", "/usr"];

/** True when `dir` is, or is an ancestor of, a root the isolation mounts protected. */
function coversAnyProtected(dir: string, extra: readonly string[] = []): boolean {
  return [...PROTECTED_ROOTS, ...extra].some(root => overlaps(dir, root));
}

export function maskedDirectories(home: string, env: NodeJS.ProcessEnv): string[] {
  const config = isAbsolute(env.XDG_CONFIG_HOME ?? "") ? env.XDG_CONFIG_HOME! : join(home, ".config");
  const state = isAbsolute(env.XDG_STATE_HOME ?? "") ? env.XDG_STATE_HOME! : join(home, ".local/state");
  const paths = [
    ...[".ssh", ".gnupg", ".aws", ".azure", ".kube", "h2a-workspace/.h2a",
      ".npm-global/lib/node_modules/@sentropic"].map(path => join(home, path)),
    ...["sentropic/h2a", "gcloud", "gh", "rclone"].flatMap(path =>
      [join(home, ".config", path), join(config, path)]),
    join(home, ".local/state/h2a"), join(state, "h2a"),
    `/run/user/${process.getuid!()}`, "/run/docker",
    ...(isAbsolute(env.H2A_ROOT ?? "") ? [env.H2A_ROOT!] : []),
    ...(isAbsolute(env.XDG_RUNTIME_DIR ?? "") ? [env.XDG_RUNTIME_DIR!] : []),
  ];
  const masks = new Set<string>();
  for (const path of paths) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory() || stat?.isSymbolicLink()) masks.add(realpathSync(path));
  }
  return [...masks].sort().filter((path, _, sorted) =>
    !sorted.some(parent => parent !== path && contains(parent, path)));
}

/** Sockets and directories where system D-Bus and systemd's SYSTEM manager listen. */
const SYSTEM_BUS_PATHS = ["/run/dbus/system_bus_socket", "/var/run/dbus/system_bus_socket", "/run/systemd/private"];
const SYSTEM_BUS_DIRS = ["/run/dbus", "/var/run/dbus", "/run/systemd"];
const MUSE_SYSTEM_BUS_ADDRESS = "unix:path=/dev/null";

export function systemBusArgs(): string[] { return ["--setenv", "DBUS_SYSTEM_BUS_ADDRESS", MUSE_SYSTEM_BUS_ADDRESS]; }

function systemdBusSockets(): string[] { return existsSync("/run/systemd") ? readdirSync("/run/systemd").filter(name => name.startsWith("io.systemd.")).map(name => join("/run/systemd", name)) : []; }

function existingPaths(candidates: readonly string[], directories = false): string[] {
  const found = candidates.filter(path => { const stat = lstatSync(path, { throwIfNoEntry: false }); return directories ? !!stat?.isDirectory() : !!stat && !stat.isDirectory(); }).map(path => realpathSync(path));
  return [...new Set(found)].sort();
}

export function userBusPaths(env: NodeJS.ProcessEnv, candidates?: readonly string[]): string[] {
  const uid = process.getuid?.(); const roots = [env.XDG_RUNTIME_DIR, uid === undefined ? undefined : `/run/user/${uid}`].filter((dir): dir is string => !!dir && isAbsolute(dir));
  const given = /^unix:path=([^,;]+)/.exec(env.DBUS_SESSION_BUS_ADDRESS ?? "")?.[1];
  const defaults = roots.flatMap(root => ["bus", "systemd/private", "systemd/io.systemd.Manager"].map(name => join(root, name)));
  return existingPaths(candidates ?? [...defaults, ...(given && roots.some(root => contains(root, given)) ? [given] : [])]);
}

/** Keep the session address only for the user bus; synthesize it from the runtime bus when absent. */
export function userBusArgs(env: NodeJS.ProcessEnv, paths: readonly string[] = userBusPaths(env)): string[] {
  const given = env.DBUS_SESSION_BUS_ADDRESS, givenPath = /^unix:path=([^,;]+)/.exec(given ?? "")?.[1];
  const keep = !!given && (given.startsWith("unix:abstract=") || (!!givenPath && paths.includes(givenPath))), bus = paths.find(path => path.endsWith("/bus"));
  return keep && given ? ["--setenv", "DBUS_SESSION_BUS_ADDRESS", given] : bus ? ["--setenv", "DBUS_SESSION_BUS_ADDRESS", `unix:path=${bus}`] : ["--unsetenv", "DBUS_SESSION_BUS_ADDRESS"];
}

/** Canonical runtime dir keeps identity; a descriptor alias only addresses its overlong socket names. */
export function runtimeSocketDir(runtimeDir: string | undefined): { path: string; dispose(): void } {
  if (!runtimeDir || Buffer.byteLength(`${runtimeDir}/systemd/io.systemd.Manager`) <= 107) return { path: runtimeDir ?? "", dispose() {} };
  let fd: number | undefined;
  try { fd = openSync(runtimeDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd), alias = `/proc/${process.pid}/fd/${fd}`;
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700 || realpathSync(alias) !== realpathSync(runtimeDir)) throw new Error("unsafe runtime directory");
    return { path: alias, dispose: () => closeSync(fd!) };
  } catch (error) { if (fd !== undefined) closeSync(fd); throw new Error(`Muse user runtime unavailable: no safe Unix socket address fits (${(error as Error).message})`); }
}

export function systemBusDirectories(candidates: readonly string[] = SYSTEM_BUS_DIRS): string[] {
  return existingPaths(candidates, true).filter(path => path !== "/run/user" && !contains("/run/user", path));
}

export function systemBusMasks(env: NodeJS.ProcessEnv, candidates: readonly string[] = [...SYSTEM_BUS_PATHS, ...systemdBusSockets()]): string[] {
  const userBus = userBusPaths(env);
  return existingPaths(candidates).filter(path => !userBus.includes(path));
}

/**
 * Package root of the h2a install that is running this module (realpath of the
 * nearest directory holding a package.json, e.g. the nested
 * `@sentropic/h2a/node_modules/@sentropic/h2a-runtime` of an npm global
 * install). The outer guard is this very file, so the isolation must keep it
 * reachable even when a mask (such as the npm global `@sentropic` scope)
 * covers it.
 */
export function ownInstallRoots(moduleFile: string = fileURLToPath(import.meta.url)): string[] {
  let dir = dirname(realpathSync(moduleFile));
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return [dir];
    const parent = dirname(dir);
    if (parent === dir) return [];
    dir = parent;
  }
}

/**
 * Absolute Git directories to bind read-write inside the outer isolation:
 * the workspace `--git-dir` and `--git-common-dir` (a linked worktree keeps
 * both in the main checkout, outside the workspace read-write bind, under
 * the read-only root). Relative answers resolve from the workspace. Only
 * the Git output terminator is stripped, so significant spaces survive,
 * and a directory that cannot be canonicalized is refused. A bind covering
 * a protected root or the home directory would reopen masked or private
 * state writable, so it is refused; a repository needs both results.
 */
export function resolveGitBindDirs(
  workspace: string, home: string, gitDir: string | undefined, gitCommonDir: string | undefined,
): string[] {
  if (gitDir === undefined || gitCommonDir === undefined) return [];
  const stripTerminator = (raw: string) =>
    raw.endsWith("\r\n") ? raw.slice(0, -2) : raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  const raws = [stripTerminator(gitDir), stripTerminator(gitCommonDir)];
  if (raws.some(raw => raw === "")) return [];
  const absolute = (raw: string) => {
    try {
      return realpathSync(resolve(workspace, raw));
    } catch {
      throw new Error("Muse outer isolation refuses a Git bind that cannot be canonicalized");
    }
  };
  let homeDir: string;
  try {
    homeDir = realpathSync(home);
  } catch {
    homeDir = resolve(home);
  }
  const dirs: string[] = [];
  for (const raw of raws) {
    const dir = absolute(raw);
    if (contains(dir, homeDir) || coversAnyProtected(dir)) {
      throw new Error("Muse outer isolation refuses a Git bind over a protected root or the home directory");
    }
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

/**
 * Real host Playwright cache (`~/.cache/ms-playwright`), when it exists and
 * canonicalizes to that authorized cache directory. A symlink to a file or
 * to a directory outside the authorized cache is refused.
 */
export function playwrightBrowsersDir(home: string): string | undefined {
  const candidate = join(home, ".cache", "ms-playwright");
  if (!lstatSync(candidate, { throwIfNoEntry: false })) return undefined;
  let target: string;
  let homeDir: string;
  try {
    target = realpathSync(candidate);
    homeDir = realpathSync(home);
  } catch {
    return undefined;
  }
  if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  return target === join(homeDir, ".cache", "ms-playwright") ? target : undefined;
}

/**
 * Mount plan of the outer isolation. bwrap applies mounts in argv order, so an
 * install root covered by a mask is bound read-only on top of the freshly
 * created tmpfs and BEFORE that tmpfs is remounted read-only: everything else
 * under the mask stays hidden, and the install stays read-only.
 */
export function museOuterMounts(options: {
  workspace: string; runDir: string; privateState: string; masks: readonly string[];
  installRoots: readonly string[]; engineSockets?: CageEngineSocketPlan; scopedHome?: string;
  systemBusPaths?: readonly string[]; systemBusDirs?: readonly string[]; exposedPaths?: readonly string[]; userBusPaths?: readonly string[]; runtimeDir?: string;
  gitDirs?: readonly string[]; playwrightBrowsers?: string; env?: NodeJS.ProcessEnv;
}): { isolationBinds: Bind[]; mounts: string[]; setEnv: Record<string, string> } {
  const { workspace, runDir, privateState, masks, scopedHome } = options;
  const exposed = (mask: string) => [...options.installRoots, ...(options.exposedPaths ?? []), ...(options.userBusPaths ?? [])].filter(root => root !== mask && contains(mask, root));
  const maskDirs = [...new Set([...masks, ...(options.systemBusDirs ?? [])])].sort().filter((path, _, all) => !all.some(parent => parent !== path && contains(parent, path)));
  const runtimeBinds = (options.userBusPaths ?? []).flatMap(socket => options.runtimeDir
    ? [{ source: socket, target: join(options.runtimeDir, socket.endsWith("/bus") ? "bus" : `systemd/${socket.slice(socket.lastIndexOf("/") + 1)}`), mode: "ro" as const }] : []);
  const playwrightBrowsers = options.playwrightBrowsers;
  const gitDirs = [...new Set(options.gitDirs ?? [])];
  // Parity binds land after every mask, so their overlap guard must see the
  // full effective mask set: caller masks plus the system-bus directories
  // and sockets, which a later bind would otherwise re-expose.
  const parityGuards = [...maskDirs, ...(options.systemBusPaths ?? [])];
  for (const dir of gitDirs) {
    if (coversAnyProtected(dir, parityGuards)) {
      throw new Error("Muse outer isolation refuses a Git bind over a protected root or a mask mount");
    }
  }
  if (playwrightBrowsers && coversAnyProtected(playwrightBrowsers, parityGuards)) {
    throw new Error("Muse outer isolation refuses a Playwright bind over a protected root or a mask mount");
  }
  const isolationBinds: Bind[] = [
    { source: "/", target: "/", mode: "ro" },
    { target: "/dev", mode: "dev" },
    { target: "/proc", mode: "proc" },
    { target: "/tmp", mode: "tmpfs" },
    { source: workspace, target: workspace, mode: "rw" },
    { source: runDir, target: runDir, mode: "ro" },
    { source: privateState, target: privateState, mode: "rw" },
    ...(scopedHome ? [{ source: scopedHome, target: scopedHome, mode: "ro" as const }] : []),
    ...maskDirs.flatMap(target => [
      { target, mode: "tmpfs" as const },
      ...exposed(target).map(root => ({ source: root, target: root, mode: "ro" as const })),
    ]), ...runtimeBinds];
  // Parity binds, after the masks: the Git dirs and the Playwright cache stay
  // visible and writable/read-only as resolved above.
  for (const dir of gitDirs) isolationBinds.push({ source: dir, target: dir, mode: "rw" });
  if (playwrightBrowsers) isolationBinds.push({ source: playwrightBrowsers, target: playwrightBrowsers, mode: "ro" });
  for (const target of options.systemBusPaths ?? []) isolationBinds.push({ source: "/dev/null", target, mode: "ro" });
  const mounts = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--remount-ro", "/tmp",
    "--bind", workspace, workspace, "--ro-bind", runDir, runDir,
    "--bind", privateState, privateState, ...runtimeBinds.flatMap(bind => ["--ro-bind", bind.source!, bind.target]),
    ...(scopedHome ? ["--ro-bind", scopedHome, scopedHome] : []),
    ...maskDirs.flatMap(path => [
      "--tmpfs", path,
      ...exposed(path).flatMap(root => ["--ro-bind", root, root]),
      ...isolationBinds.filter(bind => bind.source === "/dev/null" && contains(path, bind.target))
        .flatMap(bind => ["--ro-bind", "/dev/null", bind.target]),
      "--remount-ro", path,
    ]),
    ...gitDirs.flatMap(dir => ["--bind", dir, dir]),
    ...(playwrightBrowsers ? ["--ro-bind", playwrightBrowsers, playwrightBrowsers] : []),
    // System-bus sockets outside every masked directory are masked last, so
    // no earlier bind (workspace or parity) can leave one reachable.
    ...isolationBinds.filter(bind => bind.source === "/dev/null" && !maskDirs.some(mask => contains(mask, bind.target)))
      .flatMap(bind => ["--ro-bind", bind.source!, bind.target]),
    // The compiled policy's engine masks come after every bind above, so no
    // parity bind re-exposes a socket: the directories emptied, then the
    // sockets outside them bound over /dev/null.
    ...(options.engineSockets?.dirs ?? []).flatMap(dir => ["--tmpfs", dir, "--remount-ro", dir]),
    ...(options.engineSockets?.masks ?? []).flatMap(target => ["--ro-bind", "/dev/null", target])];
  for (const target of options.engineSockets?.dirs ?? []) isolationBinds.push({ target, mode: "tmpfs" });
  for (const target of options.engineSockets?.masks ?? []) isolationBinds.push({ source: "/dev/null", target, mode: "ro" });
  const setEnv: Record<string, string> = playwrightBrowsers && options.env?.PLAYWRIGHT_BROWSERS_PATH === undefined
    ? { PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsers }
    : {};
  return { isolationBinds, mounts, setEnv };
}

export function prepareMuseOuter(
  command: string, args: string[], cwd: string, runDir: string, reason: string,
): OuterLaunch {
  const workspace = realpathSync(cwd);
  const launch = scopedLaunchEnv(process.env, workspace, process.env.H2A_TEMP_SCOPE ?? "muse");
  const home = realpathSync(launch.HOME);
  const scopedHome = contains(launch.TMPDIR, home) ? home : undefined;
  assertMuseRunDirectory(workspace, runDir);
  const dotGit = lstatSync(join(workspace, ".git"), { throwIfNoEntry: false });
  if ((!dotGit?.isDirectory() && !dotGit?.isFile()) || (!scopedHome && contains(workspace, home)) ||
      ["/tmp", "/proc", "/dev", "/sys", "/run", "/etc", "/usr"].some(path => overlaps(path, workspace))) {
    throw new Error("Muse outer isolation requires a dedicated Git worktree");
  }
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  delete gitEnv.GIT_DIR;
  delete gitEnv.GIT_COMMON_DIR;
  delete gitEnv.GIT_WORK_TREE;
  const gitRevParse = (flag: string) => {
    const result = spawnSync("git", ["rev-parse", flag], {
      cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000, env: gitEnv,
    });
    return result.status === 0 ? result.stdout : undefined;
  };
  const gitDirOutput = gitRevParse("--git-dir");
  const gitCommonDirOutput = gitRevParse("--git-common-dir");
  const gitDirs = gitDirOutput !== undefined && gitCommonDirOutput !== undefined
    ? resolveGitBindDirs(workspace, home, gitDirOutput, gitCommonDirOutput)
    : [];
  const playwrightBrowsers = playwrightBrowsersDir(isAbsolute(process.env.HOME ?? "") ? process.env.HOME! : home);
  const env = { ...process.env, ...launch, MUSE_NO_AUTO_UPDATE: "1" };
  const masks = maskedDirectories(home, env);
  const systemBusPaths = systemBusMasks(env), userBus = userBusPaths(env);
  const self = realpathSync(fileURLToPath(import.meta.url));
  const installRoots = ownInstallRoots(self);
  if (masks.some(path => (overlaps(path, workspace) && !(scopedHome && contains(scopedHome, path))) || contains(path, home))) {
    throw new Error("Muse worktree or HOME overlaps protected state");
  }
  const parentPidNamespace = readlinkSync("/proc/self/ns/pid");
  const privateState = scopedMkdtemp("outer-", workspace, process.env.H2A_TEMP_SCOPE ?? "muse");
  const dispose = () => rmSync(privateState, { recursive: true, force: true });
  try {
    if (masks.some(path => overlaps(path, privateState))) {
      throw new Error("Muse scratchpad overlaps protected state");
    }
    const cache = join(privateState, "cache");
    const data = join(privateState, "data");
    const state = join(privateState, "state");
    const runtime = join(privateState, "runtime");
    const temp = join(privateState, "tmp");
    for (const path of [cache, data, state, runtime, join(runtime, "systemd"), temp]) mkdirSync(path, { mode: 0o700 });
    // The launcher carries no policy content (r3 1.1): it applies the local
    // default, and the compiler decides what that means for the engines.
    const engineSockets = compileCageEngineSockets(builtinCagePolicy("open"), { shimDir: join(privateState, "cage-bin") });
    writeCageEngineShims(engineSockets);
    const { isolationBinds, mounts, setEnv } = museOuterMounts({
      workspace, runDir, privateState, masks, installRoots, ...(scopedHome ? { scopedHome } : {}),
      gitDirs, env, ...(playwrightBrowsers ? { playwrightBrowsers } : {}),
      engineSockets,
      systemBusPaths, systemBusDirs: systemBusDirectories(), userBusPaths: userBus, runtimeDir: runtime,
      exposedPaths: ["io.systemd.Resolve", "stub-resolv.conf", "resolv.conf"].map(name => `/run/systemd/resolve/${name}`).filter(path => existsSync(path)),
    });
    Object.assign(env, setEnv);
    const bwrapArgs = [
      "--unshare-pid", "--new-session", "--die-with-parent", ...mounts,
      "--chdir", workspace,
      "--setenv", "TMPDIR", temp, "--setenv", "TMP", temp, "--setenv", "TEMP", temp,
      "--setenv", "H2A_LAUNCH_TMPDIR", temp,
      "--setenv", "XDG_DATA_HOME", data, "--setenv", "XDG_STATE_HOME", state,
      "--setenv", "XDG_CACHE_HOME", cache, "--setenv", "XDG_RUNTIME_DIR", runtime,
      "--setenv", "npm_config_cache", join(cache, "npm"),
      ...systemBusArgs(), ...userBusArgs(env),
      ...cageEngineEnvArgs(engineSockets, process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"),
      ...Object.entries(setEnv).flatMap(([key, value]) => ["--setenv", key, value]),
      "--unsetenv", "NODE_COMPILE_CACHE", "--unsetenv", "NODE_OPTIONS",
      "--unsetenv", "SSH_AUTH_SOCK",
      "--", process.execPath, self, parentPidNamespace,
      home, JSON.stringify(isolationBinds), command, ...args,
    ];
    return {
      command: BWRAP, args: bwrapArgs, env, dispose,
      trace: {
        isolation: "h2a-outer", isolationReason: reason, isolationBinds,
        isolationNetwork: "host-shared", isolationVerified: false,
        isolationArgvHash: createHash("sha256").update(JSON.stringify([BWRAP, ...bwrapArgs])).digest("hex"),
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

function verifyOuter(parentPidNamespace: string, home: string, binds: Bind[]): void {
  if (readlinkSync("/proc/self/ns/pid") === parentPidNamespace ||
      readlinkSync("/proc/self/ns/pid") !== readlinkSync("/proc/1/ns/pid")) {
    throw new Error("PID namespace did not change");
  }
  const mounts = new Map(readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(line => {
    const [left, right] = line.split(" - ");
    const [, , , , path, flags] = left!.split(" ");
    return [path!.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))), {
      ro: flags!.split(",").includes("ro"),
      type: right!.split(" ", 1)[0],
    }];
  }));
  if (!mounts.get("/")?.ro || mounts.get("/tmp")?.type !== "tmpfs" || !mounts.get("/tmp")?.ro ||
      mounts.get("/proc")?.type !== "proc") {
    throw new Error("read-only root, private temp, or proc mount missing");
  }
  for (const { target, mode } of binds) {
    const mount = mounts.get(target);
    if (!mount || (mode === "ro" && !mount.ro) || (mode === "rw" && mount.ro) ||
        (mode === "tmpfs" && (mount.type !== "tmpfs" || !mount.ro))) {
      throw new Error(`unexpected mount for ${target}`);
    }
  }
  const allowedWrites = new Set(binds.filter(bind => bind.mode !== "ro").map(bind => bind.target));
  const masks = binds.filter(bind => bind.mode === "tmpfs").map(bind => bind.target);
  // A read-only install root re-exposed under a mask is reachable again: a
  // writable mount below it is not hidden by the mask.
  const exposed = binds.filter(bind => bind.mode === "ro" && masks.some(mask => contains(mask, bind.target)))
    .map(bind => bind.target);
  for (const [path, mount] of mounts) {
    if (!mount.ro && !allowedWrites.has(path) && !contains("/dev", path) && !contains("/proc", path) &&
        (!masks.some(mask => contains(mask, path)) || exposed.some(root => contains(root, path)))) {
      // Some mounts under root-owned directories cannot be reached by the
      // jailed user, even when the recursive read-only bind kept their flags.
      try {
        lstatSync(path);
      } catch (error) {
        if (["EACCES", "ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
        throw error;
      }
      throw new Error(`unexpected writable mount ${path}`);
    }
  }
  // access(W_OK) checks mount writability without creating anything on the host.
  try {
    accessSync(home, constants.W_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EROFS") return;
    throw error;
  }
  throw new Error("HOME is writable outside the run's binds");
}

export function readMuseModifiedFiles(cwd: string | undefined, env?: NodeJS.ProcessEnv): string[] {
  if (!cwd) return [];
  const result = spawnSync("git", [
    "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--untracked-files=normal", "--no-renames",
  ], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000,
    env: { ...(env ?? { ...process.env, ...scopedLaunchEnv(process.env, cwd, process.env.H2A_TEMP_SCOPE ?? "muse") }), GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.status !== 0 || typeof result.stdout !== "string") return [];
  return result.stdout.split("\n").map(line => line.slice(3).trim()).filter(Boolean).slice(0, 200);
}

async function runInsideOuter(
  parentPidNamespace: string, home: string, binds: Bind[], command: string, args: string[],
): Promise<number> {
  verifyOuter(parentPidNamespace, home, binds);
  if (museIsolationOverride(args)) throw new Error("Muse isolation settings are owned by the h2a supervisor");
  const museArgs = museOuterChildArgv(args);
  const runtime = runtimeSocketDir(process.env.XDG_RUNTIME_DIR);
  if (runtime.path) process.env.XDG_RUNTIME_DIR = runtime.path;
  const version = spawnSync(command, ["--version"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: PROBE_TIMEOUT_MS,
    killSignal: "SIGKILL", maxBuffer: 8_192,
  });
  process.stdout.write(`${MUSE_OUTER_CONTROL} ${JSON.stringify({
    state: "verified", version: version.stdout?.trim().slice(0, 200) || "unknown",
  })}\n`);
  const exitCode = await new Promise<number>(done => {
    const muse = spawn(command, museArgs, { stdio: ["ignore", "inherit", "inherit"] });
    muse.on("error", error => process.stderr.write(`${error.message}\n`));
    muse.on("close", code => done(code ?? 1));
  });
  // Git may run repository-configured programs. Keep the final status inside the same jail.
  process.stdout.write(`\n${MUSE_OUTER_CONTROL} ${JSON.stringify({ modifiedFiles: readMuseModifiedFiles(process.cwd(), process.env) })}\n`);
  runtime.dispose(); return exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [parentPidNamespace, home, binds, command, ...args] = process.argv.slice(2);
  try {
    if (!parentPidNamespace || !home || !binds || !command) throw new Error("invalid private Muse guard arguments");
    process.exitCode = await runInsideOuter(parentPidNamespace, home, JSON.parse(binds), command, args);
  } catch (error) {
    process.stderr.write(`[h2a] Muse outer isolation: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}

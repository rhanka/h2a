import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const TEMP_ENV_KEYS = ["TMPDIR", "TMP", "TEMP"];
export const NO_HOST_TEMP_POLICY = "No harness work may read or write the host's /tmp (or the host OS temp dir when it resolves to /tmp): lanes, scratch and tests use <repo>/tmp/.h2a-tmp/<scope> or the session scratchpad, and TMPDIR/TMP/TEMP of every spawned CLI point there. A private tmpfs mounted on /tmp inside a sandbox (bwrap namespace or Pod) is allowed, because it is not the host's /tmp and is discarded with the sandbox.";

// System sockets may use the current user's XDG runtime location. This
// exception is for sockets only and never selects a work or scratch directory.
export const SYSTEM_SOCKET_ROOTS = ["/run/user"];
const systemTemp = ["/tmp", "/var/tmp"];
if (process.platform === "darwin") systemTemp.push("/private/tmp", "/private/var/tmp");

/** @param {string} root @param {string} candidate */
export function pathWithin(root, candidate) {
  const suffix = relative(root, candidate);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

/** @param {string} path */
export function isSystemTempPath(path) {
  return systemTemp.some(root => pathWithin(root, resolve(path)));
}

// Resolve the deepest existing ancestor before any mkdir/open or git worktree
// operation. A dangling symlink fails closed instead of being treated as missing.
/** @param {string} path */
export function canonicalWorkPath(path) {
  const absolute = resolve(path);
  let parent = absolute;
  for (;;) {
    if (lstatSync(parent, { throwIfNoEntry: false })) {
      try {
        return resolve(realpathSync(parent), relative(parent, absolute));
      } catch (error) {
        // A launcher can unlink a stale socket between the two lookups.
        // Resolve its parent even if a new socket has already appeared.
        if (error?.code !== "ENOENT" ||
            lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) throw error;
      }
    }
    parent = dirname(parent);
  }
}

/** @param {string} path */
export function assertWorkPath(path) {
  const rejectSystemTemp = candidate => {
    const root = systemTemp.find(root => pathWithin(root, resolve(candidate)));
    if (root) throw new Error(`h2a: refusing work under ${root} (${path}). ${NO_HOST_TEMP_POLICY}`);
  };
  rejectSystemTemp(path);
  const canonical = canonicalWorkPath(path);
  rejectSystemTemp(canonical);
  return canonical;
}

export function workspaceRoot(cwd = process.cwd()) {
  const workspace = assertWorkPath(cwd);
  for (let dir = workspace; dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
  }
  return workspace;
}

export function scopedTempPath(cwd = process.cwd(), scope = "h2a", scratchpad = process.env.H2A_SESSION_SCRATCHPAD) {
  const segment = /^[a-zA-Z0-9_#-]{1,100}$/.test(scope)
    ? scope
    : createHash("sha256").update(scope).digest("hex");
  const repo = workspaceRoot(cwd);
  if (scratchpad && !isAbsolute(scratchpad)) throw new Error("h2a: H2A_SESSION_SCRATCHPAD must be absolute");
  const base = scratchpad ? assertWorkPath(scratchpad) : join(repo, "tmp");
  const path = assertWorkPath(join(base, ".h2a-tmp", segment));
  if (!pathWithin(scratchpad ? base : repo, path)) throw new Error(`h2a: temporary scope escapes its workspace: ${path}`);
  return path;
}

export function scopedTempDir(cwd = process.cwd(), scope = "h2a", scratchpad = process.env.H2A_SESSION_SCRATCHPAD) {
  const path = scopedTempPath(cwd, scope, scratchpad);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

/** @param {string} prefix */
export function scopedMkdtemp(prefix, cwd = process.cwd(), scope = "h2a", scratchpad = process.env.H2A_SESSION_SCRATCHPAD) {
  if (!prefix || basename(prefix) !== prefix || prefix === "." || prefix === "..") {
    throw new Error("h2a: temporary prefix must be a filename segment");
  }
  return mkdtempSync(join(scopedTempDir(cwd, scope, scratchpad), prefix));
}

export function scopedTempEnv(cwd = process.cwd(), scope = "h2a", scratchpad = process.env.H2A_SESSION_SCRATCHPAD) {
  const root = scopedTempDir(cwd, scope, scratchpad);
  const env = {
    TMPDIR: root, TMP: root, TEMP: root,
    H2A_TEMP_WORKSPACE: assertWorkPath(cwd), H2A_TEMP_SCOPE: scope,
  };
  return scratchpad ? { ...env, H2A_SESSION_SCRATCHPAD: scratchpad } : env;
}

/** @param {NodeJS.ProcessEnv} env */
export function scopedLaunchEnv(env, cwd = process.cwd(), scope = "h2a") {
  const temp = scopedTempEnv(cwd, scope, env.H2A_SESSION_SCRATCHPAD ?? "");
  let home = env.HOME;
  if (!home || !isAbsolute(home) || isSystemTempPath(home) || isSystemTempPath(canonicalWorkPath(home))) {
    home = assertWorkPath(join(temp.TMPDIR, "home"));
    if (home === temp.TMPDIR || !pathWithin(temp.TMPDIR, home)) throw new Error("h2a: fallback HOME escapes its temporary scope");
    mkdirSync(home, { recursive: true, mode: 0o700 });
  }
  return { ...temp, HOME: home, H2A_LAUNCH_HOME: home, H2A_LAUNCH_TMPDIR: temp.TMPDIR };
}

/**
 * The runtime directory a Unix socket may bind under, or `undefined`.
 *
 * `undefined` is a NAMED answer, not a failure: every caller has a scoped
 * fallback (see `remoteRunnerSocketPath`), so the absence of a system runtime
 * dir is handled rather than fatal.
 *
 * A CANDIDATE MUST ACCEPT A WRITE, not merely be absolute. The old body
 * returned `assertWorkPath(configured)` unconditionally, so an inherited
 * variable naming a directory that does not exist came back as a usable base:
 * the caller joined onto it, `mkdirSync` failed, and the detached runner exited
 * 1 before reporting (`socket-dir-unavailable`). CI is exactly that case -- it
 * sets no `XDG_RUNTIME_DIR`, and the test sandbox replaces `/run` with an empty
 * tmpfs, so `/run/user/<uid>` is absent too.
 *
 * Existence is not enough either: a runtime dir can be mounted READ-ONLY (the
 * confinement sandbox does this to the host's `/run/user/<uid>`), and asking
 * `mkdirSync` about a directory that already exists succeeds without writing
 * anything. So the probe is a real `accessSync(W_OK)` on the chosen directory,
 * which is the permission `prepareRemoteRunnerSocketDir` and a socket bind
 * actually need.
 */
export function socketRuntimePath(env = process.env) {
  const usable = candidate => {
    try {
      mkdirSync(candidate, { recursive: true, mode: 0o700 });
      accessSync(candidate, constants.W_OK);
      return assertWorkPath(candidate);
    } catch {
      return undefined;
    }
  };
  const configured = env.XDG_RUNTIME_DIR;
  if (configured && isAbsolute(configured)) {
    const path = usable(configured);
    if (path !== undefined) return path;
  }
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const system = join(SYSTEM_SOCKET_ROOTS[0], String(uid));
  return existsSync(system) ? usable(system) : undefined;
}

/** Recognize a qualified fixture after validating its location. */
export function hasFixturePrefix(path, prefix) {
  if (typeof path !== "string" || !isAbsolute(path)) return false;
  for (let dir = assertWorkPath(path); dir !== dirname(dir); dir = dirname(dir)) {
    if (basename(dir).startsWith(prefix)) return true;
  }
  return false;
}

/** Route tmux's Unix socket independently of ordinary temporary files. */
export function tmuxSocketEnv(env = process.env) {
  const usableSocketPath = path => {
    if (!path || isSystemTempPath(path)) return undefined;
    const canonical = canonicalWorkPath(path);
    return isSystemTempPath(canonical) ? undefined : canonical;
  };
  const configured = usableSocketPath(env.TMUX_TMPDIR);
  const base = configured ?? socketRuntimePath(env)
    ?? scopedTempDir(process.cwd(), "tmux-socket", env.H2A_SESSION_SCRATCHPAD);
  /** @type {NodeJS.ProcessEnv & { TMUX_TMPDIR: string }} */
  const selected = { ...env, TMUX_TMPDIR: base };
  const endpoint = env.TMUX?.split(",", 1)[0];
  if (endpoint) {
    const callerSocket = isAbsolute(endpoint) ? usableSocketPath(endpoint) : undefined;
    if (!callerSocket || (configured && !pathWithin(configured, callerSocket))) {
      // TMUX overrides TMUX_TMPDIR in tmux itself. Drop both caller markers
      // when selecting a different server.
      delete selected.TMUX;
      delete selected.TMUX_PANE;
    }
  }
  return selected;
}

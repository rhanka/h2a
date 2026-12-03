import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const TEMP_ENV_KEYS = ["TMPDIR", "TMP", "TEMP"];

// System sockets may use the current user's XDG runtime location. This
// exception is for sockets only and never selects a work or scratch directory.
export const SYSTEM_SOCKET_ROOTS = ["/run/user"];
const systemTemp = process.platform === "darwin" ? ["/tmp", "/private/tmp"] : ["/tmp"];

/** @param {string} root @param {string} candidate */
export function pathWithin(root, candidate) {
  const suffix = relative(root, candidate);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

/** @param {string} path */
export function isSystemTempPath(path) {
  const roots = [...systemTemp, ...systemTemp.filter(root => existsSync(root)).map(root => realpathSync(root))];
  return roots.some(root => pathWithin(root, resolve(path)));
}

// Resolve the deepest existing ancestor before any mkdir/open or git worktree
// operation. A dangling symlink fails closed instead of being treated as missing.
/** @param {string} path */
export function canonicalWorkPath(path) {
  const absolute = resolve(path);
  let parent = absolute;
  for (;;) {
    const info = lstatSync(parent, { throwIfNoEntry: false });
    if (info) return resolve(realpathSync(parent), relative(parent, absolute));
    parent = dirname(parent);
  }
}

/** @param {string} path */
export function assertWorkPath(path) {
  const refuse = () => {
    throw new Error(`h2a: refusing work under /tmp (${path}). Use <repo>/tmp or H2A_SESSION_SCRATCHPAD.`);
  };
  if (isSystemTempPath(path)) refuse();
  const canonical = canonicalWorkPath(path);
  if (isSystemTempPath(canonical)) refuse();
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
export function scopedMkdtemp(prefix, cwd = process.cwd(), scope = "h2a") {
  if (!prefix || basename(prefix) !== prefix || prefix === "." || prefix === "..") {
    throw new Error("h2a: temporary prefix must be a filename segment");
  }
  return mkdtempSync(join(scopedTempDir(cwd, scope), prefix));
}

export function scopedTempEnv(cwd = process.cwd(), scope = "h2a", scratchpad = process.env.H2A_SESSION_SCRATCHPAD) {
  const root = scopedTempDir(cwd, scope, scratchpad);
  const env = {
    TMPDIR: root, TMP: root, TEMP: root,
    H2A_TEMP_WORKSPACE: assertWorkPath(cwd), H2A_TEMP_SCOPE: scope,
  };
  return scratchpad ? { ...env, H2A_SESSION_SCRATCHPAD: scratchpad } : env;
}

export function socketRuntimePath(env = process.env) {
  const configured = env.XDG_RUNTIME_DIR;
  if (configured && isAbsolute(configured)) return assertWorkPath(configured);
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const system = join(SYSTEM_SOCKET_ROOTS[0], String(uid));
  return existsSync(system) ? assertWorkPath(system) : undefined;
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
  const base = env.TMUX_TMPDIR
    ? assertWorkPath(env.TMUX_TMPDIR)
    : socketRuntimePath(env) ?? scopedTempDir(process.cwd(), "tmux-socket", env.H2A_SESSION_SCRATCHPAD);
  const endpoint = env.TMUX?.split(",", 1)[0];
  if (endpoint && isAbsolute(endpoint)) assertWorkPath(endpoint);
  return { ...env, TMUX_TMPDIR: base };
}

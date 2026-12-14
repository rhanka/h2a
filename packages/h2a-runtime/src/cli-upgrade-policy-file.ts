/** CLI upgrade policy file trust check (#838 W11, design 3.2 rules 1 to 5), applied before the
 * W10 parser. Mirrors the hardened reader of `cage-policy-resolver.ts` (#845): a regular file
 * owned by the workstation user, not group- or other-writable, not a symbolic link, its path and
 * ancestors outside every lane-writable root, the path from operator-level configuration only.
 * One descriptor opened `O_NOFOLLOW` is checked, read, closed, its real path re-checked, so a
 * substitution cannot pass. Any failure gives the base policy plus one notice for `swarm`. */
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, readFileSync, readSync, type Stats } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { CLI_UPGRADE_POLICY_BASE, parseCliUpgradePolicy, type CliUpgradePolicyRead } from "./cli-upgrade-policy.js";

export const CLI_UPGRADE_POLICY_ENV = "H2A_CLI_UPGRADE_POLICY";
export const CLI_UPGRADE_POLICY_CONFIG_KEY = "cliUpgradePolicy";
/** The numbered rule of 3.2 a refusal belongs to, so a notice names the rule it broke. */
export type CliUpgradePolicyTrustRule = 1 | 2 | 3 | 4 | 5;
export interface CliUpgradePolicyNotice {
  readonly code: "policy-file-untrusted";
  readonly rule: CliUpgradePolicyTrustRule;
  readonly detail: string;
  /** Named session that receives it: the base policy's `recipient` (3.1). */
  readonly recipient: string;
}
export interface CliUpgradePolicyFileRead extends CliUpgradePolicyRead {
  /** Exactly one on a failed trust check, none otherwise. */
  readonly notices: readonly CliUpgradePolicyNotice[];
}
export interface CliUpgradePolicyReadOptions {
  /** Lane worktrees, lane scratch and cache directories, and every directory a cage policy
   * binds writable, as the #829 cage compiler lists them. */
  readonly laneWritableRoots: readonly string[];
  /** Owner tests pass a foreign uid; production uses the workstation user. Root is allowed for
   * the directories only, as in the resolver: h2a also runs under a system-owned prefix. */
  readonly ownerUid?: number;
  readonly allowUnmappedRootUserns?: boolean;
}
export class CliUpgradePolicyPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUpgradePolicyPathError";
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Rule 5: one operator-level key (environment or operator configuration), never a workspace
 * or lane file. A path that is not absolute is refused rather than resolved against a cwd. */
export function cliUpgradePolicyPath(env: Record<string, string | undefined>, operatorConfig: unknown): string {
  const settings = isRecord(operatorConfig) ? operatorConfig[CLI_UPGRADE_POLICY_CONFIG_KEY] : undefined;
  const fromConfig = isRecord(settings) && typeof settings.path === "string" ? settings.path : undefined;
  const configured = env[CLI_UPGRADE_POLICY_ENV] || fromConfig;
  if (!configured) throw new CliUpgradePolicyPathError(`no cli upgrade policy path: set ${CLI_UPGRADE_POLICY_ENV} or ${CLI_UPGRADE_POLICY_CONFIG_KEY}.path in the operator configuration`);
  if (!isAbsolute(configured)) throw new CliUpgradePolicyPathError(`cli upgrade policy path must be absolute: ${configured}`);
  return configured;
}

const trusted = (read: CliUpgradePolicyRead): CliUpgradePolicyFileRead => ({ ...read, notices: [] });
type TrustRefusal = { kind: "untrusted"; rule: CliUpgradePolicyTrustRule; detail: string };
type ProtectedFileRead = { kind: "file"; text: string } | { kind: "missing"; detail: string } | TrustRefusal;
const untrusted = (rule: CliUpgradePolicyTrustRule, detail: string): TrustRefusal => ({ kind: "untrusted", rule, detail });
const within = (root: string, candidate: string): boolean => {
  const suffix = relative(root, candidate);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
};
export const sameFileIdentity = (a: Pick<Stats, "dev" | "ino">, b: Pick<Stats, "dev" | "ino">): boolean =>
  Number.isFinite(a.dev) && Number.isFinite(a.ino) && a.dev === b.dev && a.ino === b.ino;
/** Rule 1: a directory may belong to the workstation user or to root, a file to the user only. */
function ownerRefusal(stats: Stats, owner: number | undefined, what: "policy file" | "policy directory", at: string): TrustRefusal | undefined {
  if (owner === undefined || stats.uid === owner || (what === "policy directory" && stats.uid === 0)) return undefined;
  return untrusted(1, `${what} owned by uid ${stats.uid}: expected ${owner}${what === "policy directory" ? " or root" : ""}: ${at}`);
}

interface LaneRootId { readonly label: string; readonly dev: number; readonly ino: number; readonly paths: readonly string[] }
function openLaneRoots(roots: readonly string[], openedFds: number[]): readonly LaneRootId[] | TrustRefusal {
  const ids: LaneRootId[] = [];
  for (const root of roots) {
    try {
      if (!root) throw new Error("empty path");
      const resolved = resolve(root), rfd = openSync(resolved, constants.O_RDONLY | constants.O_NONBLOCK);
      openedFds.push(rfd);
      const st = fstatSync(rfd);
      if (!sameFileIdentity(st, st)) throw new Error("invalid device/inode");
      ids.push({ label: root, dev: st.dev, ino: st.ino, paths: [resolved, realpathSync(`/proc/self/fd/${rfd}`)] });
    } catch (error) {
      return untrusted(4, `cannot establish lane-writable root identity for ${root}: ${(error as Error).message}`);
    }
  }
  return ids;
}
function readBounded(fd: number, entryRef: string, file: string, before: Stats, maxBytes: number): ProtectedFileRead {
  if (before.size > maxBytes) return untrusted(3, `policy file exceeds ${maxBytes} bytes: ${file}`);
  const bytes = Buffer.alloc(maxBytes + 1);
  let length = 0;
  for (let n = 1; n > 0 && length < bytes.length; length += n) n = readSync(fd, bytes, length, bytes.length - length, null);
  if (length > maxBytes) return untrusted(3, `policy file exceeds ${maxBytes} bytes: ${file}`);
  const after = fstatSync(fd), current = lstatSync(entryRef);
  if (after.nlink !== 1 || length !== before.size || after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || !sameFileIdentity(current, before)) {
    return untrusted(3, `policy file changed while reading: ${file}`);
  }
  return { kind: "file", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)) };
}
/** Read an operator-held policy via a `/proc/self/fd` descriptor walk, keeping every descriptor open until read completes. */
export function readProtectedOperatorFile(path: string, options: CliUpgradePolicyReadOptions, maxBytes?: number): ProtectedFileRead {
  if (!isAbsolute(path) || path.split(sep).includes("..")) return untrusted(5, `policy path must be absolute and free of parent traversal: ${path}`);
  if (!constants.O_NOFOLLOW || !constants.O_DIRECTORY) return untrusted(3, "descriptor-anchored open without following symbolic links is unavailable");
  const file = resolve(path), rootPath = parse(file).root, segments = relative(rootPath, file).split(sep).filter(Boolean);
  if (segments.length === 0) return untrusted(3, `policy path must be a regular file: ${file}`);
  const owner = options.ownerUid ?? process.getuid?.();
  if (owner === undefined) return untrusted(1, "policy ownership verification is unavailable");
  const openedFds: number[] = [], dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let fileFd: number | undefined, walkReady = false, read: ProtectedFileRead;
  const walk = (): ProtectedFileRead => {
    let dirFd = openSync(rootPath, dirFlags);
    openedFds.push(dirFd);
    let procRoot = "";
    try { procRoot = realpathSync(`/proc/self/fd/${dirFd}`); } catch { /* Checked below. */ }
    if (procRoot !== rootPath) return untrusted(3, `secure descriptor walk via /proc/self/fd is unavailable: ${file}`);
    const laneRoots = openLaneRoots(options.laneWritableRoots, openedFds);
    if ("kind" in laneRoots) return laneRoots;
    const matchLane = (st: Stats) => laneRoots.find((r) => sameFileIdentity(st, r));
    const checkDir = (st: Stats, at: string): TrustRefusal | undefined => {
      if (!st.isDirectory()) return untrusted(3, `policy ancestor must be a directory without symbolic links: ${at}`);
      const lane = matchLane(st);
      if (lane !== undefined) return untrusted(4, `refusing a policy path inside the lane-writable root ${lane.label}: ${file}`);
      if (st.mode & 0o022) return untrusted(2, `refusing a group- or other-writable policy directory: ${at}`);
      return options.allowUnmappedRootUserns && at === rootPath && st.uid === 65534 && (() => { try { return !readFileSync("/proc/self/uid_map", "utf8").split("\n").some((l) => /^\s*0\s+/.test(l)); } catch { return false; } })() ? undefined : ownerRefusal(st, owner, "policy directory", at);
    };
    walkReady = true;
    let walked = rootPath;
    for (const name of ["", ...segments.slice(0, -1)]) {
      if (name) {
        walked = join(walked, name);
        dirFd = openSync(`/proc/self/fd/${dirFd}/${name}`, dirFlags);
        openedFds.push(dirFd);
      }
      const refusal = checkDir(fstatSync(dirFd), walked);
      if (refusal !== undefined) return refusal;
    }
    const fileRef = `/proc/self/fd/${dirFd}/${segments.at(-1)!}`;
    fileFd = openSync(fileRef, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    openedFds.push(fileFd);
    const stats = fstatSync(fileFd);
    if (!stats.isFile()) return untrusted(3, `policy path must be a regular file: ${file}`);
    if (maxBytes !== undefined && stats.nlink !== 1) return untrusted(3, `policy file must have one link: ${file}`);
    const openedPath = realpathSync(`/proc/self/fd/${fileFd}`);
    const fileLane = matchLane(stats) ?? laneRoots.find((r) => r.paths.some((p) => within(p, openedPath)));
    if (fileLane !== undefined) return untrusted(4, `refusing a policy path inside the lane-writable root ${fileLane.label}: ${openedPath}`);
    if (stats.mode & 0o022) return untrusted(2, `refusing a group- or other-writable policy file: ${file}`);
    return ownerRefusal(stats, owner, "policy file", file) ?? (maxBytes === undefined
      ? { kind: "file", text: readFileSync(fileFd, "utf8") }
      : readBounded(fileFd, fileRef, file, stats, maxBytes));
  };
  try { read = walk(); } catch (error) {
    read = walkReady && fileFd === undefined && (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing", detail: `policy file is missing: ${file}` }
      : untrusted(3, `cannot ${fileFd === undefined ? "open" : "read"} the policy file ${file}: ${(error as Error).message}`);
  }
  let closeError: Error | undefined;
  for (let i = openedFds.length - 1; i >= 0; i--) try { closeSync(openedFds[i]!); } catch (error) { closeError ??= error as Error; }
  return closeError ? untrusted(3, `cannot close the policy file ${file}: ${closeError.message}`) : read;
}
export function readCliUpgradePolicyFile(path: string, options: CliUpgradePolicyReadOptions): CliUpgradePolicyFileRead {
  const read = readProtectedOperatorFile(path, options);
  if (read.kind === "file") return trusted(parseCliUpgradePolicy(read.text));
  const base = parseCliUpgradePolicy(undefined);
  if (read.kind === "missing") return trusted(base);
  return { ...base, notices: [{ code: "policy-file-untrusted", rule: read.rule, detail: read.detail, recipient: CLI_UPGRADE_POLICY_BASE.recipient }] };
}

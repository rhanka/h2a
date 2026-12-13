/** CLI upgrade policy file trust check (#838 W11, design 3.2 rules 1 to 5), applied before the
 * W10 parser. Mirrors the hardened reader of `cage-policy-resolver.ts` (#845): a regular file
 * owned by the workstation user, not group- or other-writable, not a symbolic link, its path and
 * ancestors outside every lane-writable root, the path from operator-level configuration only.
 * One descriptor opened `O_NOFOLLOW` is checked, read, closed, its real path re-checked, so a
 * substitution cannot pass. Any failure gives the base policy plus one notice for `swarm`. */
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, readFileSync, readSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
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
/** Every directory above `file`, nearest first, up to the filesystem root. */
function ancestorsOf(file: string): string[] {
  const chain: string[] = [];
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    chain.push(directory);
    if (directory === parse(directory).root) return chain;
  }
}
/** Rule 1: a directory may belong to the workstation user or to root, a file to the user only. */
function ownerRefusal(stats: Stats, owner: number | undefined, what: "policy file" | "policy directory", at: string): TrustRefusal | undefined {
  if (owner === undefined || stats.uid === owner || (what === "policy directory" && stats.uid === 0)) return undefined;
  return untrusted(1, `${what} owned by uid ${stats.uid}: expected ${owner}${what === "policy directory" ? " or root" : ""}: ${at}`);
}
/** Rules 3 and 2 over one chain of ancestors, plus rule 1 when an `owner` is expected, but for the
 * filesystem root: no ancestor is left to hold it to account, and a confined user namespace
 * reports the host root as the overflow uid, which no fixture can avoid. Its mode is still
 * checked. The requested chain refuses symbolic links; the descriptor's resolved chain cannot hold
 * any, and it is the one whose ownership is asked: that is the binding the review wants. */
function chainRefusal(start: string, owner?: number): TrustRefusal | undefined {
  let directory = parse(start).root;
  for (const component of ["", ...relative(directory, dirname(start)).split(sep).filter(Boolean)]) {
    directory = join(directory, component);
    const stats = lstatSync(directory);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return untrusted(3, `policy ancestor must be a directory without symbolic links: ${directory}`);
    if (stats.mode & 0o022) return untrusted(2, `refusing a group- or other-writable policy directory: ${directory}`);
    const unowned = directory === parse(directory).root ? undefined : ownerRefusal(stats, owner, "policy directory", directory);
    if (unowned !== undefined) return unowned;
  }
  return undefined;
}
/** The one path the descriptor really names: `/proc/self/fd` on Linux, else the canonical path
 * only when both it and its resolution still hold the very dev and ino the descriptor holds. */
function descriptorPath(fd: number, canonical: string, stats: Stats): string | undefined {
  try { return realpathSync(`/proc/self/fd/${fd}`); } catch { /* Not Linux: fall back to dev and ino. */ }
  try {
    const resolved = realpathSync(canonical), atResolved = lstatSync(resolved);
    return atResolved.dev === stats.dev && atResolved.ino === stats.ino ? resolved : undefined;
  } catch { return undefined; }
}

function readBounded(fd: number, file: string, before: Stats, maxBytes: number): ProtectedFileRead {
  if (before.size > maxBytes) return untrusted(3, `policy file exceeds ${maxBytes} bytes: ${file}`);
  const bytes = Buffer.alloc(maxBytes + 1);
  let length = 0;
  while (length < bytes.length) {
    const count = readSync(fd, bytes, length, bytes.length - length, null);
    if (count === 0) break;
    length += count;
  }
  if (length > maxBytes) return untrusted(3, `policy file exceeds ${maxBytes} bytes: ${file}`);
  const after = fstatSync(fd);
  const current = lstatSync(file);
  if (after.nlink !== 1 || length !== before.size || after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
      current.dev !== before.dev || current.ino !== before.ino) {
    return untrusted(3, `policy file changed while reading: ${file}`);
  }
  return { kind: "file", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)) };
}

/** Read an operator-held policy through one verified descriptor. A bounded read also
 * requires a single link and checks for replacement or modification during the read. */
export function readProtectedOperatorFile(
  path: string, options: CliUpgradePolicyReadOptions, maxBytes?: number,
): ProtectedFileRead {
  if (!isAbsolute(path) || path.split(sep).includes("..")) return untrusted(5, `policy path must be absolute and free of parent traversal: ${path}`);
  const file = resolve(path);
  const real = ((): string | undefined => { try { return realpathSync(file); } catch { return undefined; } })();
  const roots = options.laneWritableRoots.flatMap((root) => { try { return [resolve(root), realpathSync(root)]; } catch { return [resolve(root)]; } });
  const laneRoot = (candidate: string): string | undefined => roots.find((root) => within(root, candidate));
  // Rule 4 on the requested chain, before any descriptor exists, then again on the descriptor's.
  const lane = [...new Set([...(real === undefined ? [] : [real]), file, ...ancestorsOf(real ?? file)])].map(laneRoot).find((root) => root !== undefined);
  if (lane !== undefined) return untrusted(4, `refusing a policy path inside the lane-writable root ${lane}: ${file}`);
  if (!constants.O_NOFOLLOW) return untrusted(3, "opening the policy file without following symbolic links is unavailable");
  const owner = options.ownerUid ?? process.getuid?.();
  if (maxBytes !== undefined && owner === undefined) return untrusted(1, "policy ownership verification is unavailable");
  /** Rules 3 and 2 on the file the descriptor holds, 1 on its owner, then 4, 3, 2 and 1 on the one
   * path it names: a name can be exchanged. Nothing returns past the close; one descriptor stays open. */
  const inspect = (fd: number, stats: Stats): TrustRefusal | undefined => {
    if (!stats.isFile()) return untrusted(3, `policy path must be a regular file: ${file}`);
    if (maxBytes !== undefined && stats.nlink !== 1) return untrusted(3, `policy file must have one link: ${file}`);
    if (stats.mode & 0o022) return untrusted(2, `refusing a group- or other-writable policy file: ${file}`);
    const unowned = ownerRefusal(stats, owner, "policy file", file);
    if (unowned !== undefined) return unowned;
    const opened = descriptorPath(fd, real ?? file, stats);
    if (opened === undefined) return untrusted(3, `cannot bind the opened policy descriptor to one path: ${file}`);
    const openedLane = laneRoot(opened);
    if (openedLane !== undefined) return untrusted(4, `refusing a policy path inside the lane-writable root ${openedLane}: ${opened}`);
    return chainRefusal(opened, owner);
  };
  let fd: number | undefined, read: ProtectedFileRead;
  try {
    const linked = chainRefusal(file);
    if (linked !== undefined) {
      read = linked;
    } else {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stats = fstatSync(fd);
      read = inspect(fd, stats) ?? (maxBytes === undefined
        ? { kind: "file", text: readFileSync(fd, "utf8") }
        : readBounded(fd, file, stats, maxBytes));
    }
  } catch (error) {
    // Only a file missing before any open is the operator saying nothing: a later ENOENT keeps a notice.
    read = fd === undefined && (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing", detail: `policy file is missing: ${file}` }
      : untrusted(3, `cannot ${fd === undefined ? "open" : "read"} the policy file ${file}: ${(error as Error).message}`);
  }
  if (fd === undefined) return read;
  try {
    closeSync(fd);
  } catch (error) {
    // The descriptor is the check, so losing it is a refusal rather than a silent success.
    return untrusted(3, `cannot close the policy file ${file}: ${(error as Error).message}`);
  }
  return read;
}

export function readCliUpgradePolicyFile(path: string, options: CliUpgradePolicyReadOptions): CliUpgradePolicyFileRead {
  const read = readProtectedOperatorFile(path, options);
  if (read.kind === "file") return trusted(parseCliUpgradePolicy(read.text));
  const base = parseCliUpgradePolicy(undefined);
  if (read.kind === "missing") return trusted(base);
  return {
    ...base,
    notices: [{ code: "policy-file-untrusted", rule: read.rule, detail: read.detail, recipient: CLI_UPGRADE_POLICY_BASE.recipient }],
  };
}

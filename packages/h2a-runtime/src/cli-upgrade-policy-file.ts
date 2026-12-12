/** CLI upgrade policy file trust check (#838 W11, design 3.2 rules 1 to 5), applied before the
 * W10 parser. Mirrors the hardened reader of `cage-policy-resolver.ts` (#845) rather than
 * inventing another one: the file must be a regular file owned by the workstation user, not
 * group- or other-writable, not a symbolic link, its path and ancestors outside every
 * lane-writable root, and the path comes from the operator-level configuration only. It is
 * checked, read and closed through one descriptor opened `O_NOFOLLOW`. Any failure gives the
 * base policy plus exactly one notice for `swarm`; no session is touched and nothing is written. */
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, readFileSync, type Stats } from "node:fs";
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
  /** Owner tests pass a foreign uid; production uses the workstation user. Root is allowed,
   * as in the resolver: h2a also runs under a system-owned prefix. */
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

const untrusted = (rule: CliUpgradePolicyTrustRule, detail: string): CliUpgradePolicyFileRead => ({
  ...parseCliUpgradePolicy(undefined),
  notices: [{ code: "policy-file-untrusted", rule, detail, recipient: CLI_UPGRADE_POLICY_BASE.recipient }],
});
const trusted = (read: CliUpgradePolicyRead): CliUpgradePolicyFileRead => ({ ...read, notices: [] });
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

export function readCliUpgradePolicyFile(path: string, options: CliUpgradePolicyReadOptions): CliUpgradePolicyFileRead {
  if (!isAbsolute(path) || path.split(sep).includes("..")) return untrusted(5, `policy path must be absolute and free of parent traversal: ${path}`);
  const file = resolve(path);
  const real = ((): string | undefined => { try { return realpathSync(file); } catch { return undefined; } })();
  const roots = options.laneWritableRoots.flatMap((root) => {
    try { return [resolve(root), realpathSync(root)]; } catch { return [resolve(root)]; }
  });
  // Rule 4, on the resolved path and on each of its ancestors.
  const chain = [...new Set([...(real === undefined ? [] : [real]), file, ...ancestorsOf(real ?? file)])];
  const lane = roots.find((root) => chain.some((candidate) => within(root, candidate)));
  if (lane !== undefined) return untrusted(4, `refusing a policy path inside the lane-writable root ${lane}: ${file}`);
  if (!constants.O_NOFOLLOW) return untrusted(3, "opening the policy file without following symbolic links is unavailable");
  const owner = options.ownerUid ?? process.getuid?.();
  const owned = (stats: Stats, what: string): CliUpgradePolicyNotice | undefined =>
    owner !== undefined && stats.uid !== owner && stats.uid !== 0
      ? { code: "policy-file-untrusted", rule: 1, detail: `${what} owned by uid ${stats.uid}: expected ${owner} or root`, recipient: CLI_UPGRADE_POLICY_BASE.recipient }
      : undefined;
  let fd: number | undefined;
  try {
    let directory = parse(file).root;
    let parent: Stats | undefined;
    for (const component of ["", ...relative(directory, dirname(file)).split(sep).filter(Boolean)]) {
      directory = join(directory, component);
      const stats = lstatSync(directory);
      if (!stats.isDirectory() || stats.isSymbolicLink()) return untrusted(3, `policy ancestor must be a directory without symbolic links: ${directory}`);
      if (stats.mode & 0o022) return untrusted(2, `refusing a write-shared policy directory: ${directory}`);
      parent = stats;
    }
    const unowned = parent === undefined ? undefined : owned(parent, "policy directory");
    if (unowned !== undefined) return { ...parseCliUpgradePolicy(undefined), notices: [unowned] };
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    if (!stats.isFile()) return untrusted(3, `policy path must be a regular file: ${file}`);
    if (stats.mode & 0o022) return untrusted(2, `refusing a write-shared policy file: ${file}`);
    const fileUnowned = owned(stats, "policy file");
    if (fileUnowned !== undefined) return { ...parseCliUpgradePolicy(undefined), notices: [fileUnowned] };
    return trusted(parseCliUpgradePolicy(readFileSync(fd, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return trusted(parseCliUpgradePolicy(undefined));
    return untrusted(3, `cannot open the policy file ${file}: ${(error as Error).message}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

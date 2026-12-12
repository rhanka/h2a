/** CLI upgrade watch: source table, pure semver comparator, passive installed readers (#838 W1, W2, W3).
 * Readers only read files on disk: no process, no network, no session touched. A CLI
 * with no usable source is `source-gap`, never guessed. */
import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { CliUpgradePolicyDocument } from "./cli-upgrade-policy.js";

export type CliName = "claude" | "codex" | "vibe" | "muse" | "agy" | "h2a" | "kiri";
export type UpgradeSourceKind = "npm" | "pypi" | "apt" | "source-gap";
export type VersionScheme = "semver" | "debian" | "none";
/** Installed version compared with one channel version. */
export type ChannelRelation = "ahead" | "current" | "behind" | "unknown";

export interface CliSource {
  readonly cli: CliName;
  readonly kind: UpgradeSourceKind;
  /** npm package, PyPI project or apt package; absent for a `source-gap`. */
  readonly packageName?: string;
  /** Dist-tags followed for this CLI; empty outside the npm registry. */
  readonly distTags: readonly string[];
  readonly versionScheme: VersionScheme;
  readonly note?: string;
}

const freezeSource = (source: CliSource): CliSource =>
  Object.freeze({ ...source, distTags: Object.freeze([...source.distTags]) });

export const CLI_SOURCES: readonly CliSource[] = Object.freeze([
  freezeSource({
    cli: "claude", kind: "npm", packageName: "@anthropic-ai/claude-code",
    distTags: ["stable", "latest", "next"], versionScheme: "semver",
  }),
  freezeSource({
    cli: "codex", kind: "npm", packageName: "@openai/codex",
    distTags: ["latest"], versionScheme: "semver",
    note: "only latest is followed; per-platform tags are ignored",
  }),
  freezeSource({
    cli: "vibe", kind: "pypi", packageName: "mistral-vibe",
    distTags: [], versionScheme: "semver", note: "PyPI JSON index; no dist-tags",
  }),
  freezeSource({
    cli: "muse", kind: "source-gap", distTags: [], versionScheme: "none",
    note: "self-updating launcher; no passive channel source demonstrated",
  }),
  freezeSource({
    cli: "agy", kind: "source-gap", distTags: [], versionScheme: "none",
    note: "no update source identified",
  }),
  freezeSource({
    cli: "h2a", kind: "npm", packageName: "@sentropic/h2a",
    distTags: ["latest", "next"], versionScheme: "semver",
  }),
  freezeSource({
    cli: "kiri", kind: "apt", packageName: "kiri-lite",
    distTags: [], versionScheme: "debian", note: "local apt cache only; never apt update",
  }),
]);

export const CLI_SOURCE_BY_CLI: Readonly<Record<CliName, CliSource>> = Object.freeze(
  Object.fromEntries(CLI_SOURCES.map((source) => [source.cli, source])) as Record<CliName, CliSource>,
);

/** Source row for a CLI name, or undefined when the name is not a watched CLI. */
export function cliSource(cli: string): CliSource | undefined {
  if (!Object.hasOwn(CLI_SOURCE_BY_CLI, cli)) return undefined;
  return (CLI_SOURCE_BY_CLI as Readonly<Record<string, CliSource | undefined>>)[cli];
}

const STRICT_SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

interface ParsedSemver {
  readonly major: bigint;
  readonly minor: bigint;
  readonly patch: bigint;
  readonly prerelease: readonly (string | bigint)[];
}

function parseSemver(value: string): ParsedSemver | undefined {
  const match = STRICT_SEMVER.exec(value);
  if (!match) return undefined;
  const prerelease = match[4];
  return {
    major: BigInt(match[1] ?? "0"), minor: BigInt(match[2] ?? "0"), patch: BigInt(match[3] ?? "0"),
    prerelease: prerelease
      ? prerelease.split(".").map((part) => (/^\d+$/.test(part) ? BigInt(part) : part))
      : [],
  };
}

/** True for a strict semver string; anything else is never treated as a version. */
export function isStrictSemver(value: string): boolean {
  return parseSemver(value) !== undefined;
}

function comparePrerelease(
  a: readonly (string | bigint)[],
  b: readonly (string | bigint)[],
): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    const leftBigInt = typeof left === "bigint";
    const rightBigInt = typeof right === "bigint";
    if (leftBigInt && rightBigInt) return (left as bigint) > (right as bigint) ? 1 : -1;
    if (leftBigInt !== rightBigInt) return leftBigInt ? -1 : 1;
    return String(left) > String(right) ? 1 : -1;
  }
  if (a.length !== b.length) return a.length > b.length ? 1 : -1;
  return 0;
}

/** Compare two strict semver strings: -1, 0 or 1, or undefined if either is not strict semver. */
export function compareSemver(a: string, b: string): number | undefined {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return undefined;
  if (left.major !== right.major) return left.major > right.major ? 1 : -1;
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1;
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** Installed compared with one channel version; `unknown` when either is not strict semver. */
export function relationToChannel(installed: string, channelVersion: string): ChannelRelation {
  const comparison = compareSemver(installed, channelVersion);
  if (comparison === undefined) return "unknown";
  if (comparison > 0) return "ahead";
  if (comparison < 0) return "behind";
  return "current";
}

/** Relation of the installed version to each named channel version. */
export function compareToChannels(
  installed: string,
  channels: Readonly<Record<string, string>>,
): Readonly<Record<string, ChannelRelation>> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(channels).map(([name, version]) => [name, relationToChannel(installed, version)]),
    ),
  );
}

/** Passive installed-version reads (W2): files on disk only, never a run binary. */
export type InstalledVersionStatus = "ok" | "source-gap";
export interface InstalledVersionRead { readonly cli: CliName; readonly status: InstalledVersionStatus; readonly version?: string; readonly sourcePath?: string; readonly detail?: string }
/** Passive locations per CLI: the launch link or file (never run), the npm package
 * directory, the site-packages directory (vibe), the dpkg status file (kiri). */
export interface InstalledVersionLocations { readonly executablePath?: string; readonly packageDir?: string; readonly sitePackagesDir?: string; readonly dpkgStatusPath?: string }
/** The only file operations a reader may use; injectable so a test can fake disk. */
export interface InstalledVersionFs { readFileSync(path: string): string; readdirSync(path: string): string[]; readlinkSync(path: string): string; realpathSync(path: string): string }
export const DPKG_STATUS_PATH = "/var/lib/dpkg/status";
const defaultInstalledFs: InstalledVersionFs = Object.freeze({ readFileSync: (p: string) => readFileSync(p, "utf8"), readdirSync: (p: string) => readdirSync(p), readlinkSync: (p: string) => readlinkSync(p), realpathSync: (p: string) => realpathSync(p) });
type PassiveHit = { readonly version: string; readonly sourcePath: string };
interface PassiveMiss { readonly status: Exclude<InstalledVersionStatus, "ok">; readonly detail: string; readonly sourcePath?: string }
type PassiveResult = PassiveHit | PassiveMiss;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function realpathOr(fs: InstalledVersionFs, path: string): string | undefined { try { return fs.realpathSync(path); } catch { return undefined; } }
function isPackageDir(dir: string, expectedName: string): boolean { const want = expectedName.split("/"); const got = dir.split(sep); return want.every((part, i) => got[got.length - want.length + i] === part); }
function installedRead(cli: CliName, result: PassiveResult): InstalledVersionRead {
  if ("version" in result) return Object.freeze({ cli, status: "ok", version: result.version, sourcePath: result.sourcePath });
  return Object.freeze(result.sourcePath === undefined ? { cli, status: result.status, detail: result.detail } : { cli, status: result.status, detail: result.detail, sourcePath: result.sourcePath });
}
type PackageJsonProbe =
  | { readonly kind: "hit"; readonly hit: PassiveHit }
  | { readonly kind: "absent" | "foreign" }
  | { readonly kind: "invalid"; readonly miss: PassiveMiss };
function probePackageJson(fs: InstalledVersionFs, dir: string, expectedName: string): PackageJsonProbe {
  const path = join(dir, "package.json");
  const realFile = realpathOr(fs, path); if (realFile === undefined) return { kind: "absent" };
  const realDir = realpathOr(fs, dir);
  if (realDir === undefined || dirname(realFile) !== realDir) return { kind: "invalid", miss: { status: "source-gap", detail: `package.json at ${path} escapes ${dir}`, sourcePath: path } };
  let text: string; try { text = fs.readFileSync(path); } catch { return { kind: "absent" }; }
  let parsed: unknown; try { parsed = JSON.parse(text); } catch { return { kind: "invalid", miss: { status: "source-gap", detail: `package.json at ${path} is not valid JSON`, sourcePath: path } }; }
  if (!isRecord(parsed)) return { kind: "invalid", miss: { status: "source-gap", detail: `package.json at ${path} is not an object`, sourcePath: path } };
  if (parsed.name !== expectedName) return { kind: "foreign" };
  const version = parsed.version;
  if (typeof version !== "string" || parseSemver(version) === undefined) return { kind: "invalid", miss: { status: "source-gap", detail: `${expectedName} package.json at ${path} has no strict semver version`, sourcePath: path } };
  return { kind: "hit", hit: { version, sourcePath: path } };
}
function packageJsonInDir(fs: InstalledVersionFs, dir: string, expectedName: string): PassiveResult {
  const probe = probePackageJson(fs, dir, expectedName);
  if (probe.kind === "hit") return probe.hit;
  if (probe.kind === "invalid") return probe.miss;
  const path = join(dir, "package.json");
  return probe.kind === "absent" ? { status: "source-gap", detail: `no package.json at ${path}` } : { status: "source-gap", detail: `package.json at ${path} is not ${expectedName}`, sourcePath: path };
}
function packageJsonAboveExecutable(fs: InstalledVersionFs, executablePath: string, expectedName: string): PassiveResult {
  const resolved = realpathOr(fs, executablePath);
  if (resolved === undefined) return { status: "source-gap", detail: `cannot canonicalize executable ${executablePath}` };
  let dir = dirname(resolved);
  for (let depth = 0; depth < 8; depth++) {
    if (isPackageDir(dir, expectedName)) {
      const probe = probePackageJson(fs, dir, expectedName);
      if (probe.kind === "hit") return probe.hit;
      if (probe.kind === "invalid") return probe.miss;
      const at = join(dir, "package.json");
      return { status: "source-gap", detail: probe.kind === "foreign" ? `package.json at ${at} is not ${expectedName}` : `no package.json at ${at}`, sourcePath: at };
    }
    const parent = dirname(dir); if (parent === dir) break; dir = parent;
  }
  return { status: "source-gap", detail: `no ${expectedName} package directory above ${executablePath}` };
}
function symlinkVersionSegment(fs: InstalledVersionFs, executablePath: string): PassiveHit | undefined {
  let target: string; try { target = fs.readlinkSync(executablePath); } catch { return undefined; }
  const canonical = realpathOr(fs, resolve(dirname(executablePath), target));
  if (canonical === undefined) return undefined;
  const parts = canonical.split(sep).filter((part) => part !== "");
  const last = parts.at(-1); const prev = parts.at(-2); const prev2 = parts.at(-3);
  const version = last === "claude" && prev2 === "versions" ? prev : prev === "versions" ? last : undefined;
  return version !== undefined && parseSemver(version) !== undefined ? { version, sourcePath: canonical } : undefined;
}
/** `Field: value` lines of one header block, up to the first blank line; continuation lines are skipped and a duplicate field refuses the block. */
function headerFields(text: string): ReadonlyMap<string, string> | undefined {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) { if (line === "") break; const match = /^([A-Za-z][A-Za-z0-9-]*):[ \t]*(.*)$/.exec(line); if (!match) continue; const key = match[1] ?? ""; if (fields.has(key)) return undefined; fields.set(key, (match[2] ?? "").trim()); }
  return fields;
}
const DIST_INFO_RE = /^mistral[-_.]vibe-.+\.dist-info$/i;
function distInfoVersion(fs: InstalledVersionFs, sitePackagesDir: string): PassiveResult {
  const realSite = realpathOr(fs, sitePackagesDir);
  if (realSite === undefined) return { status: "source-gap", detail: `no site-packages directory at ${sitePackagesDir}` };
  let entries: string[]; try { entries = fs.readdirSync(sitePackagesDir); } catch { return { status: "source-gap", detail: `no site-packages directory at ${sitePackagesDir}` }; }
  const candidates = entries.filter((entry) => DIST_INFO_RE.test(entry)).sort();
  if (candidates.length === 0) return { status: "source-gap", detail: `no mistral-vibe dist-info in ${sitePackagesDir}` };
  if (candidates.length > 1) return { status: "source-gap", detail: `several mistral-vibe dist-info directories in ${sitePackagesDir}` };
  const dirName = candidates[0] ?? "";
  const dirPath = join(sitePackagesDir, dirName);
  const realDirPath = realpathOr(fs, dirPath);
  if (realDirPath === undefined || dirname(realDirPath) !== realSite) return { status: "source-gap", detail: `dist-info ${dirName} escapes ${sitePackagesDir}`, sourcePath: dirPath };
  const metadataPath = join(dirPath, "METADATA");
  const realMetadata = realpathOr(fs, metadataPath);
  if (realMetadata === undefined || dirname(realMetadata) !== realDirPath) return { status: "source-gap", detail: `METADATA at ${metadataPath} is missing or escapes ${dirPath}`, sourcePath: metadataPath };
  let text: string; try { text = fs.readFileSync(metadataPath); } catch { return { status: "source-gap", detail: `METADATA at ${metadataPath} cannot be read`, sourcePath: metadataPath }; }
  const fields = headerFields(text);
  if (fields === undefined) return { status: "source-gap", detail: `METADATA at ${metadataPath} has a duplicate field`, sourcePath: metadataPath };
  const name = fields.get("Name"); const version = fields.get("Version");
  if (name === undefined || name.toLowerCase().replace(/[-_.]+/g, "-") !== "mistral-vibe" || version === undefined || parseSemver(version) === undefined) return { status: "source-gap", detail: `METADATA at ${metadataPath} has no usable Name and Version for mistral-vibe`, sourcePath: metadataPath };
  return { version, sourcePath: metadataPath };
}
function dpkgVersion(fs: InstalledVersionFs, statusPath: string, packageName: string): PassiveResult {
  let text: string;
  try { text = fs.readFileSync(statusPath); } catch { return { status: "source-gap", detail: `no dpkg status file at ${statusPath}` }; }
  for (const stanza of text.split(/\r?\n[ \t]*\r?\n/)) {
    const fields = headerFields(stanza);
    if (fields === undefined || fields.get("Package") !== packageName) continue;
    const status = fields.get("Status");
    if (status === undefined || status.trim().split(/\s+/)[2] !== "installed") return { status: "source-gap", detail: `${packageName} is not installed (${status ?? "absent"})`, sourcePath: statusPath };
    const version = fields.get("Version");
    if (version === undefined || version === "") return { status: "source-gap", detail: `${packageName} stanza has no Version`, sourcePath: statusPath };
    return { version, sourcePath: statusPath };
  }
  return { status: "source-gap", detail: `${packageName} is absent from ${statusPath}`, sourcePath: statusPath };
}
/** Installed version of one CLI, read passively from disk. `source-gap` for muse
 * and agy: no passive source is demonstrated for them, so nothing is guessed. */
export function readInstalledVersion(cli: CliName, locations: InstalledVersionLocations = {}, fs: InstalledVersionFs = defaultInstalledFs): InstalledVersionRead {
  const source = cliSource(cli);
  if (source === undefined) return Object.freeze({ cli, status: "source-gap", detail: `unknown CLI: ${cli}` });
  if (source.kind === "source-gap" || source.packageName === undefined) return Object.freeze({ cli, status: "source-gap", detail: source.note ?? `${cli} has no passive installed-version source` });
  const packageName = source.packageName;
  const noLocation: PassiveMiss = { status: "source-gap", detail: `no passive location supplied for ${cli}` };
  if (source.kind === "npm") {
    if (locations.packageDir !== undefined) return installedRead(cli, packageJsonInDir(fs, locations.packageDir, packageName));
    if (locations.executablePath !== undefined) {
      if (cli === "claude") {
        const hit = symlinkVersionSegment(fs, locations.executablePath);
        if (hit !== undefined) return installedRead(cli, hit);
      }
      return installedRead(cli, packageJsonAboveExecutable(fs, locations.executablePath, packageName));
    }
    return installedRead(cli, noLocation);
  }
  if (source.kind === "pypi") {
    if (locations.sitePackagesDir === undefined) return installedRead(cli, noLocation);
    return installedRead(cli, distInfoVersion(fs, locations.sitePackagesDir));
  }
  return installedRead(cli, dpkgVersion(fs, locations.dpkgStatusPath ?? DPKG_STATUS_PATH, packageName));
}

/** Installed-channel reads (W3, D1): which channel each install follows, from the policy
 * fields `default.channel` and `cli.<cli>.channel` (W10). Pure lookup over the parsed policy
 * and the W1 source table: no file, no process, no network, no session. */
export type InstalledChannelStatus = "ok" | "source-gap";
/** `policy`: an explicit configured name, checked against the source. `sole-track`: the
 * source has one track (PyPI, apt), so `installed` is determined and has no name. */
export type InstalledChannelOrigin = "policy" | "sole-track";
export interface InstalledChannelRead {
  readonly cli: CliName;
  readonly status: InstalledChannelStatus;
  /** Effective configured channel: `cli.<cli>.channel` when present, else `default.channel`; "" when unusable. */
  readonly configuredChannel: string;
  /** Resolved channel name; absent on `source-gap`, and on a sole-track source (no named channel). */
  readonly channel?: string;
  readonly origin?: InstalledChannelOrigin;
  readonly detail?: string;
}
const INSTALLED_CHANNEL = "installed";
/** Effective configured channel for one CLI, or "" when the policy shape carries no usable name. */
function configuredChannelOf(policy: unknown, cli: string): string {
  if (!isRecord(policy)) return "";
  const cliTable = isRecord(policy.cli) ? policy.cli : undefined;
  const entry = cliTable !== undefined && isRecord(cliTable[cli]) ? cliTable[cli] : undefined;
  const fallback = isRecord(policy.default) ? policy.default.channel : undefined;
  // A present override decides alone: `??` would read an unusable value as an absent one and
  // silently answer with another channel, so presence is tested on the property itself.
  const raw = entry !== undefined && Object.hasOwn(entry, "channel") ? entry.channel : fallback;
  return typeof raw === "string" && raw !== "" ? raw : "";
}
/** Channel the install of one CLI follows. An explicit policy name must be a channel the W1
 * source table follows for that CLI; any other name is `source-gap`, never replaced by
 * another channel. `"installed"` is determined only on a sole-track source: no passive
 * install-side marker records which npm dist-tag an install used (package.json records
 * name and version only), and a `source-gap` source (muse, agy) has nothing to follow,
 * so both give `source-gap` — never a guess of `latest`. */
export function readInstalledChannel(cli: CliName, policy: CliUpgradePolicyDocument): InstalledChannelRead {
  const configuredChannel = configuredChannelOf(policy, cli);
  const gap = (detail: string): InstalledChannelRead => Object.freeze({ cli, status: "source-gap", configuredChannel, detail });
  const source = cliSource(cli);
  if (source === undefined) return gap(`unknown CLI: ${cli}`);
  if (configuredChannel === "") return gap(`no usable channel configured for ${cli}`);
  if (source.kind === "source-gap") return gap(source.note ?? `${cli} has no update source`);
  if (configuredChannel !== INSTALLED_CHANNEL) {
    if (source.kind !== "npm") return gap(`${cli} source ${source.kind} has no named channel ${configuredChannel}`);
    if (!source.distTags.includes(configuredChannel)) return gap(`${configuredChannel} is not a followed channel of ${cli} (${source.distTags.join(", ")})`);
    return Object.freeze({ cli, status: "ok" as const, configuredChannel, channel: configuredChannel, origin: "policy" as const });
  }
  if (source.kind !== "npm") return Object.freeze({ cli, status: "ok" as const, configuredChannel, origin: "sole-track" as const });
  return gap(`the channel followed by the ${cli} install cannot be determined passively: its install records no dist-tag`);
}

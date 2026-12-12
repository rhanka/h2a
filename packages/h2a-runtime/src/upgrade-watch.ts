/** CLI upgrade watch: source table, pure semver comparator, passive installed readers (#838 W1, W2).
 * Readers only read files on disk: no process, no network, no session touched. A CLI
 * with no usable source is `source-gap`, never guessed. */
import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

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
export type InstalledVersionStatus = "ok" | "source-gap" | "not-found" | "unreadable";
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
function installedRead(cli: CliName, result: PassiveResult): InstalledVersionRead {
  if ("version" in result) return Object.freeze({ cli, status: "ok", version: result.version, sourcePath: result.sourcePath });
  return Object.freeze(result.sourcePath === undefined ? { cli, status: result.status, detail: result.detail } : { cli, status: result.status, detail: result.detail, sourcePath: result.sourcePath });
}
type PackageJsonProbe =
  | { readonly kind: "hit"; readonly hit: PassiveHit }
  | { readonly kind: "absent" | "foreign" }
  | { readonly kind: "unreadable"; readonly miss: PassiveMiss };
function probePackageJson(fs: InstalledVersionFs, dir: string, expectedName: string): PackageJsonProbe {
  const path = join(dir, "package.json");
  let text: string;
  try { text = fs.readFileSync(path); } catch { return { kind: "absent" }; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { kind: "unreadable", miss: { status: "unreadable", detail: `package.json at ${path} is not valid JSON`, sourcePath: path } }; }
  if (!isRecord(parsed)) return { kind: "unreadable", miss: { status: "unreadable", detail: `package.json at ${path} is not an object`, sourcePath: path } };
  if (parsed.name !== expectedName) return { kind: "foreign" };
  const version = parsed.version;
  if (typeof version !== "string" || parseSemver(version) === undefined) return { kind: "unreadable", miss: { status: "unreadable", detail: `${expectedName} package.json at ${path} has no strict semver version`, sourcePath: path } };
  return { kind: "hit", hit: { version, sourcePath: path } };
}
function packageJsonInDir(fs: InstalledVersionFs, dir: string, expectedName: string): PassiveResult {
  const probe = probePackageJson(fs, dir, expectedName);
  if (probe.kind === "hit") return probe.hit;
  if (probe.kind === "unreadable") return probe.miss;
  const path = join(dir, "package.json");
  return probe.kind === "absent" ? { status: "not-found", detail: `no package.json at ${path}` } : { status: "unreadable", detail: `package.json at ${path} is not ${expectedName}`, sourcePath: path };
}
function packageJsonAboveExecutable(fs: InstalledVersionFs, executablePath: string, expectedName: string): PassiveResult {
  let resolved = executablePath;
  try { resolved = fs.realpathSync(executablePath); } catch { /* keep the given path */ }
  let dir = dirname(resolved);
  for (let depth = 0; depth < 8; depth++) {
    const probe = probePackageJson(fs, dir, expectedName);
    if (probe.kind === "hit") return probe.hit;
    if (probe.kind === "unreadable") return probe.miss;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { status: "not-found", detail: `no ${expectedName} package.json above ${executablePath}` };
}
function symlinkVersionSegment(fs: InstalledVersionFs, executablePath: string): PassiveHit | undefined {
  let target: string;
  try { target = fs.readlinkSync(executablePath); } catch { return undefined; }
  const resolvedTarget = resolve(dirname(executablePath), target);
  const segment = resolvedTarget.split(sep).find((part) => parseSemver(part) !== undefined);
  return segment === undefined ? undefined : { version: segment, sourcePath: resolvedTarget };
}
/** First `Field: value` lines of one header block; continuation lines are skipped. */
function headerFields(text: string): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) { const match = /^([A-Za-z][A-Za-z0-9-]*):[ \t]*(.*)$/.exec(line); if (match && !fields.has(match[1] ?? "")) fields.set(match[1] ?? "", (match[2] ?? "").trim()); }
  return fields;
}
const DIST_INFO_RE = /^mistral[-_.]vibe-(.+)\.dist-info$/i;
function distInfoVersion(fs: InstalledVersionFs, sitePackagesDir: string): PassiveResult {
  let entries: string[];
  try { entries = fs.readdirSync(sitePackagesDir); } catch { return { status: "not-found", detail: `no site-packages directory at ${sitePackagesDir}` }; }
  const candidates = entries.filter((entry) => DIST_INFO_RE.test(entry)).sort();
  if (candidates.length === 0) return { status: "not-found", detail: `no mistral-vibe dist-info in ${sitePackagesDir}` };
  if (candidates.length > 1) return { status: "unreadable", detail: `several mistral-vibe dist-info directories in ${sitePackagesDir}` };
  const dirName = candidates[0] ?? "";
  const dirPath = join(sitePackagesDir, dirName);
  const metadataPath = join(dirPath, "METADATA");
  try {
    const fields = headerFields(fs.readFileSync(metadataPath));
    const name = fields.get("Name");
    if (name !== undefined && name.toLowerCase().replace(/[-_.]+/g, "-") !== "mistral-vibe") return { status: "unreadable", detail: `METADATA at ${metadataPath} is not mistral-vibe`, sourcePath: metadataPath };
    const version = fields.get("Version");
    if (version !== undefined && parseSemver(version) !== undefined) return { version, sourcePath: metadataPath };
  } catch { /* fall through to the directory name */ }
  const version = DIST_INFO_RE.exec(dirName)?.[1]?.split("-")[0];
  if (version !== undefined && parseSemver(version) !== undefined) return { version, sourcePath: dirPath };
  return { status: "unreadable", detail: `no usable Version in dist-info ${dirName}`, sourcePath: dirPath };
}
function dpkgVersion(fs: InstalledVersionFs, statusPath: string, packageName: string): PassiveResult {
  let text: string;
  try { text = fs.readFileSync(statusPath); } catch { return { status: "not-found", detail: `no dpkg status file at ${statusPath}` }; }
  for (const stanza of text.split(/\r?\n[ \t]*\r?\n/)) {
    const fields = headerFields(stanza);
    if (fields.get("Package") !== packageName) continue;
    const status = fields.get("Status");
    if (status !== undefined && !status.includes("installed")) return { status: "not-found", detail: `${packageName} is not installed (${status})`, sourcePath: statusPath };
    const version = fields.get("Version");
    if (version === undefined || version === "") return { status: "unreadable", detail: `${packageName} stanza has no Version`, sourcePath: statusPath };
    return { version, sourcePath: statusPath };
  }
  return { status: "not-found", detail: `${packageName} is absent from ${statusPath}`, sourcePath: statusPath };
}
/** Installed version of one CLI, read passively from disk. `source-gap` for muse
 * and agy: no passive source is demonstrated for them, so nothing is guessed. */
export function readInstalledVersion(cli: CliName, locations: InstalledVersionLocations = {}, fs: InstalledVersionFs = defaultInstalledFs): InstalledVersionRead {
  const source = cliSource(cli);
  if (source === undefined) return Object.freeze({ cli, status: "source-gap", detail: `unknown CLI: ${cli}` });
  if (source.kind === "source-gap" || source.packageName === undefined) return Object.freeze({ cli, status: "source-gap", detail: source.note ?? `${cli} has no passive installed-version source` });
  const packageName = source.packageName;
  const noLocation: PassiveMiss = { status: "not-found", detail: `no passive location supplied for ${cli}` };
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

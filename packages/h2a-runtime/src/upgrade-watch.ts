/** CLI upgrade watch: source table and pure semver comparator (#838 W1).
 * Pure only: no file read, no network call, no binary executed, no session
 * touched. A CLI with no usable channel source is `source-gap`, never guessed. */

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

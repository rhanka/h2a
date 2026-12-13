import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { CLI_UPGRADE_POLICY_BASE, parseCliUpgradePolicy, type CliUpgradePolicyDocument } from "./cli-upgrade-policy.js";
import {
  CLI_SOURCES,
  cliSource,
  compareSemver,
  compareToChannels,
  readInstalledChannel,
  readInstalledVersion,
  relationToChannel,
  type CliName,
} from "./upgrade-watch.js";
import { readRunningIdentity, type RunningIdentityFs } from "./upgrade-watch-identity.js";

// Fictitious version values only.
describe("upgrade watch source table and comparator (W1, #838)", () => {
  it("installed equal to next and above latest gives ahead on latest and current on next", () => {
    expect(compareToChannels("2.1.346", { latest: "2.1.340", next: "2.1.346" })).toEqual({
      latest: "ahead",
      next: "current",
    });
    expect(relationToChannel("2.1.346", "2.1.340")).toBe("ahead");
    expect(relationToChannel("2.1.346", "2.1.346")).toBe("current");
    expect(relationToChannel("2.1.346", "2.1.350")).toBe("behind");
  });

  it("names, for each CLI, the registry followed and its dist-tags", () => {
    expect(CLI_SOURCES.map((source) => source.cli)).toEqual([
      "claude", "codex", "vibe", "muse", "agy", "h2a", "kiri",
    ]);
    expect(cliSource("claude")).toMatchObject({
      kind: "npm", packageName: "@anthropic-ai/claude-code",
      distTags: ["stable", "latest", "next"], versionScheme: "semver",
    });
    expect(cliSource("codex")).toMatchObject({
      kind: "npm", packageName: "@openai/codex", distTags: ["latest"],
    });
    expect(cliSource("h2a")).toMatchObject({
      kind: "npm", packageName: "@sentropic/h2a", distTags: ["latest", "next"],
    });
    expect(cliSource("vibe")).toMatchObject({
      kind: "pypi", packageName: "mistral-vibe", distTags: [],
    });
    expect(cliSource("kiri")).toMatchObject({
      kind: "apt", packageName: "kiri-lite", distTags: [], versionScheme: "debian",
    });
    expect(cliSource("muse")?.kind).toBe("source-gap");
    expect(cliSource("agy")?.kind).toBe("source-gap");
    expect(cliSource("unknown-cli")).toBeUndefined();
    const names: CliName[] = CLI_SOURCES.map((source) => source.cli);
    expect(names).toContain("claude");
  });

  it("compares strict semver, prerelease included, and refuses other strings", () => {
    expect(compareSemver("1.2.3", "1.2.3")).toBe(0);
    expect(compareSemver("1.2.4", "1.2.3")).toBe(1);
    expect(compareSemver("1.2.3", "1.2.4")).toBe(-1);
    expect(compareSemver("2.0.0-next.1", "1.9.9")).toBe(1);
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareSemver("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBe(-1);
    expect(compareSemver("not-a-version", "1.0.0")).toBeUndefined();
    expect(compareSemver("1.0", "1.0.0")).toBeUndefined();
    expect(relationToChannel("2.1.346", "next")).toBe("unknown");
    expect(relationToChannel("garbage", "2.1.346")).toBe("unknown");
    expect(compareToChannels("garbage", { latest: "1.0.0", next: "2.0.0" })).toEqual({
      latest: "unknown", next: "unknown",
    });
  });

  it("regression: accepts build metadata and ignores it in comparison", () => {
    expect(compareSemver("1.2.3+build.42", "1.2.3")).toBe(0);
    expect(compareSemver("1.2.3+build.42", "1.2.3+other.001-x")).toBe(0);
    expect(compareSemver("1.2.3-alpha+001", "1.2.3-alpha")).toBe(0);
    expect(compareSemver("1.2.3+", "1.2.3")).toBeUndefined();
    expect(compareSemver("1.2.3+build..42", "1.2.3")).toBeUndefined();
    expect(compareSemver("1.2.3+build_42", "1.2.3")).toBeUndefined();
    expect(relationToChannel("1.2.3+build.42", "1.2.3")).toBe("current");
  });

  it("regression: keeps integer precision beyond the safe-integer limit", () => {
    expect(compareSemver("9007199254740993.0.0", "9007199254740992.0.0")).toBe(1);
    expect(compareSemver("9007199254740992.0.0", "9007199254740993.0.0")).toBe(-1);
    expect(compareSemver("1.0.0-9007199254740993", "1.0.0-9007199254740992")).toBe(1);
    expect(compareSemver("1.0.0-9007199254740992", "1.0.0-9007199254740993")).toBe(-1);
  });

  it("regression: rejects versions surrounded by spaces", () => {
    expect(compareSemver(" 1.2.3", "1.2.3")).toBeUndefined();
    expect(compareSemver("1.2.3 ", "1.2.3")).toBeUndefined();
    expect(compareSemver("1.2.3", " 1.2.3")).toBeUndefined();
    expect(relationToChannel(" 1.2.3", "1.2.3")).toBe("unknown");
  });

  it("regression: cliSource returns undefined for inherited property names", () => {
    expect(cliSource("constructor")).toBeUndefined();
    expect(cliSource("toString")).toBeUndefined();
    expect(cliSource("__proto__")).toBeUndefined();
    expect(cliSource("hasOwnProperty")).toBeUndefined();
  });
});

// Fictitious versions and layouts only. A "binary" below is a sentinel script:
// running it would create its marker file, so a marker proves execution.
function fixture<T>(build: (root: string) => T): T {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "upgrade-watch-w2-")));
  try { return build(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function sentinelExecutable(path: string, marker: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\ntouch "${marker}"\n`);
  chmodSync(path, 0o755);
}
function packageJson(dir: string, name: string, version: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "package.json");
  writeFileSync(path, `${JSON.stringify({ name, version })}\n`);
  return path;
}

describe("passive installed-version readers (W2, #838)", () => {
  it("never executes a binary: the codex sentinel stays untouched and the version comes from package.json", () => {
    fixture((root) => {
      const marker = join(root, "executed");
      const pkg = join(root, "lib", "node_modules", "@openai", "codex");
      packageJson(pkg, "@openai/codex", "9.9.9");
      const realBin = join(pkg, "dist", "codex");
      sentinelExecutable(realBin, marker);
      const link = join(root, "bin", "codex");
      mkdirSync(join(root, "bin"), { recursive: true });
      symlinkSync(realBin, link);
      const read = readInstalledVersion("codex", { executablePath: link });
      expect(read.status).toBe("ok");
      expect(read.version).toBe("9.9.9");
      expect(read.sourcePath).toBe(join(pkg, "package.json"));
      expect(existsSync(marker)).toBe(false);
    });
  });

  it("uses no process execution primitive anywhere in the reader module", () => {
    const source = readFileSync(fileURLToPath(new URL("./upgrade-watch.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/node:child_process|\bexecFile\s*\(|\bexecSync\s*\(|\bspawnSync\s*\(|\bspawn\s*\(|(?<![\w.])exec\s*\(/);
  });

  it("gives source-gap for muse and agy even when every location is supplied", () => {
    fixture((root) => {
      const marker = join(root, "executed");
      const bin = join(root, "bin", "muse");
      sentinelExecutable(bin, marker);
      const pkg = packageJson(join(root, "pkg"), "@sentropic/h2a", "7.7.7");
      const locations = {
        executablePath: bin, packageDir: join(root, "pkg"),
        sitePackagesDir: root, dpkgStatusPath: pkg,
      };
      expect(readInstalledVersion("muse", locations)).toMatchObject({ cli: "muse", status: "source-gap" });
      expect(readInstalledVersion("agy", locations)).toMatchObject({ cli: "agy", status: "source-gap" });
      expect(readInstalledVersion("muse", locations).version).toBeUndefined();
      expect(existsSync(marker)).toBe(false);
    });
    expect(readInstalledVersion("no-such-cli" as CliName, {})).toMatchObject({ status: "source-gap" });
  });

  it("reads claude from the symlink target version segment, without running it", () => {
    fixture((root) => {
      const marker = join(root, "executed");
      const realBin = join(root, "versions", "8.8.8", "claude");
      sentinelExecutable(realBin, marker);
      const link = join(root, "bin", "claude");
      mkdirSync(join(root, "bin"), { recursive: true });
      symlinkSync(realBin, link);
      const read = readInstalledVersion("claude", { executablePath: link });
      expect(read).toMatchObject({ status: "ok", version: "8.8.8", sourcePath: realBin });
      expect(existsSync(marker)).toBe(false);
    });
  });

  it("reads h2a and codex from an explicit package.json directory", () => {
    fixture((root) => {
      packageJson(join(root, "h2a-pkg"), "@sentropic/h2a", "7.7.7");
      packageJson(join(root, "codex-pkg"), "@openai/codex", "9.9.9");
      expect(readInstalledVersion("h2a", { packageDir: join(root, "h2a-pkg") })).toMatchObject({
        status: "ok", version: "7.7.7", sourcePath: join(root, "h2a-pkg", "package.json"),
      });
      expect(readInstalledVersion("codex", { packageDir: join(root, "codex-pkg") }).version).toBe("9.9.9");
      expect(readInstalledVersion("claude", { packageDir: join(root, "codex-pkg") }).status).toBe("source-gap");
    });
  });

  it("reads vibe from the dist-info METADATA Version line", () => {
    fixture((root) => {
      const distInfo = join(root, "site-packages", "mistral_vibe-6.6.6.dist-info");
      mkdirSync(distInfo, { recursive: true });
      writeFileSync(join(distInfo, "METADATA"), "Metadata-Version: 2.1\nName: mistral-vibe\nVersion: 6.6.6\n");
      const read = readInstalledVersion("vibe", { sitePackagesDir: join(root, "site-packages") });
      expect(read).toMatchObject({ status: "ok", version: "6.6.6", sourcePath: join(distInfo, "METADATA") });
    });
  });

  it("reads kiri from the dpkg status file, verbatim, other stanzas ignored", () => {
    fixture((root) => {
      const status = join(root, "dpkg-status");
      writeFileSync(status, [
        "Package: other-tool", "Status: install ok installed", "Version: 1.0.0-1", "",
        "Package: kiri-lite", "Status: install ok installed", "Version: 6.6.6-4", "",
      ].join("\n"));
      const read = readInstalledVersion("kiri", { dpkgStatusPath: status });
      expect(read).toMatchObject({ status: "ok", version: "6.6.6-4", sourcePath: status });
    });
  });

  it("reports every absence or unreadable metadata as source-gap instead of guessing a version", () => {
    fixture((root) => {
      expect(readInstalledVersion("codex", {})).toMatchObject({ status: "source-gap" });
      expect(readInstalledVersion("codex", { packageDir: join(root, "missing") }).status).toBe("source-gap");
      const badJson = join(root, "bad"); mkdirSync(badJson, { recursive: true });
      writeFileSync(join(badJson, "package.json"), "{not json\n");
      expect(readInstalledVersion("codex", { packageDir: badJson }).status).toBe("source-gap");
      packageJson(join(root, "badver"), "@openai/codex", "not-a-version");
      expect(readInstalledVersion("codex", { packageDir: join(root, "badver") }).status).toBe("source-gap");
      mkdirSync(join(root, "empty-site"), { recursive: true });
      expect(readInstalledVersion("vibe", { sitePackagesDir: join(root, "empty-site") }).status).toBe("source-gap");
      const status = join(root, "dpkg-status");
      writeFileSync(status, "Package: other-tool\nVersion: 1.0.0-1\n");
      expect(readInstalledVersion("kiri", { dpkgStatusPath: status }).status).toBe("source-gap");
      expect(readInstalledVersion("kiri", { dpkgStatusPath: join(root, "missing") }).status).toBe("source-gap");
    });
  });

  it("regression: claude refuses a broken symlink and an unrelated semver segment, accepts only the documented versions layout", () => {
    fixture((root) => {
      const marker = join(root, "executed");
      const brokenLink = join(root, "bin", "claude-broken");
      mkdirSync(join(root, "bin"), { recursive: true });
      symlinkSync(join(root, "versions", "9.9.9", "claude"), brokenLink);
      const broken = readInstalledVersion("claude", { executablePath: brokenLink });
      expect(broken.status).toBe("source-gap");
      expect(broken.version).toBeUndefined();
      const otherBin = join(root, "othertool", "8.8.8", "bin", "claude");
      sentinelExecutable(otherBin, marker);
      const otherLink = join(root, "bin", "claude-other");
      symlinkSync(otherBin, otherLink);
      const unrelated = readInstalledVersion("claude", { executablePath: otherLink });
      expect(unrelated.status).toBe("source-gap");
      expect(unrelated.version).toBeUndefined();
      const nativeBin = join(root, "share", "claude", "versions", "7.7.7");
      sentinelExecutable(nativeBin, marker);
      const nativeLink = join(root, "bin", "claude-native");
      symlinkSync(nativeBin, nativeLink);
      expect(readInstalledVersion("claude", { executablePath: nativeLink })).toMatchObject({
        status: "ok", version: "7.7.7", sourcePath: nativeBin,
      });
      expect(existsSync(marker)).toBe(false);
    });
  });

  it("regression: refuses package.json and METADATA symlinks escaping their installation directory", () => {
    fixture((root) => {
      const outsidePkg = join(root, "outside-pkg");
      packageJson(outsidePkg, "@openai/codex", "5.5.5");
      const pkgDir = join(root, "codex-pkg");
      mkdirSync(pkgDir, { recursive: true });
      symlinkSync(join(outsidePkg, "package.json"), join(pkgDir, "package.json"));
      const escapedPkg = readInstalledVersion("codex", { packageDir: pkgDir });
      expect(escapedPkg.status).toBe("source-gap");
      expect(escapedPkg.version).toBeUndefined();
      const outsideDist = join(root, "outside-dist", "mistral_vibe-6.6.6.dist-info");
      mkdirSync(outsideDist, { recursive: true });
      writeFileSync(join(outsideDist, "METADATA"), "Name: mistral-vibe\nVersion: 6.6.6\n");
      const site = join(root, "site-packages");
      mkdirSync(site, { recursive: true });
      symlinkSync(outsideDist, join(site, "mistral_vibe-6.6.6.dist-info"));
      const escapedDist = readInstalledVersion("vibe", { sitePackagesDir: site });
      expect(escapedDist.status).toBe("source-gap");
      expect(escapedDist.version).toBeUndefined();
      const outsideMeta = join(root, "outside-meta", "METADATA");
      mkdirSync(join(root, "outside-meta"), { recursive: true });
      writeFileSync(outsideMeta, "Name: mistral-vibe\nVersion: 6.6.6\n");
      const dist2 = join(root, "site2", "mistral_vibe-6.6.6.dist-info");
      mkdirSync(dist2, { recursive: true });
      symlinkSync(outsideMeta, join(dist2, "METADATA"));
      const escapedMeta = readInstalledVersion("vibe", { sitePackagesDir: join(root, "site2") });
      expect(escapedMeta.status).toBe("source-gap");
      expect(escapedMeta.version).toBeUndefined();
    });
  });

  it("regression: npm ascent stops at the expected package and never continues after a realpath failure", () => {
    fixture((root) => {
      const marker = join(root, "executed");
      const pkg = join(root, "lib", "node_modules", "@openai", "codex");
      const realBin = join(pkg, "dist", "codex");
      sentinelExecutable(realBin, marker);
      packageJson(join(root, "lib", "node_modules"), "@openai/codex", "5.5.5");
      const link = join(root, "bin", "codex");
      mkdirSync(join(root, "bin"), { recursive: true });
      symlinkSync(realBin, link);
      expect(readInstalledVersion("codex", { executablePath: link }).status).toBe("source-gap");
      packageJson(root, "@openai/codex", "4.4.4");
      const brokenDir = join(root, "bin2");
      mkdirSync(brokenDir, { recursive: true });
      const broken = join(brokenDir, "codex");
      symlinkSync(join(root, "missing-target", "codex"), broken);
      const readBroken = readInstalledVersion("codex", { executablePath: broken });
      expect(readBroken.status).toBe("source-gap");
      expect(readBroken.version).toBeUndefined();
      expect(existsSync(marker)).toBe(false);
    });
  });

  it("regression: vibe never derives a version from the dist-info directory name", () => {
    fixture((root) => {
      const site = join(root, "site-packages");
      const distInfo = join(site, "mistral_vibe-1.0.0-beta.1.dist-info");
      mkdirSync(distInfo, { recursive: true });
      const missing = readInstalledVersion("vibe", { sitePackagesDir: site });
      expect(missing.status).toBe("source-gap");
      expect(missing.version).toBeUndefined();
      writeFileSync(join(distInfo, "METADATA"), "Name: mistral-vibe\nVersion: not-a-version\n");
      const invalid = readInstalledVersion("vibe", { sitePackagesDir: site });
      expect(invalid.status).toBe("source-gap");
      expect(invalid.version).toBeUndefined();
    });
  });

  it("regression: METADATA parsing stops at the blank line, requires Name and Version, and refuses duplicates", () => {
    fixture((root) => {
      const metadataRead = (siteName: string, text: string) => {
        const distInfo = join(root, siteName, "mistral_vibe-6.6.6.dist-info");
        mkdirSync(distInfo, { recursive: true });
        writeFileSync(join(distInfo, "METADATA"), text);
        return readInstalledVersion("vibe", { sitePackagesDir: join(root, siteName) });
      };
      const inBody = metadataRead("site-body", "Metadata-Version: 2.1\n\nName: mistral-vibe\nVersion: 6.6.6\n");
      expect(inBody.status).toBe("source-gap");
      expect(inBody.version).toBeUndefined();
      const versionInBody = metadataRead("site-version-body", "Name: mistral-vibe\n\nVersion: 6.6.6\n");
      expect(versionInBody.status).toBe("source-gap");
      expect(versionInBody.version).toBeUndefined();
      const duplicate = metadataRead("site-duplicate", "Name: mistral-vibe\nVersion: 6.6.6\nVersion: 7.7.7\n");
      expect(duplicate.status).toBe("source-gap");
      expect(duplicate.version).toBeUndefined();
    });
  });

  it("regression: kiri requires the dpkg status third field to be exactly installed", () => {
    fixture((root) => {
      const notInstalled = join(root, "status-not-installed");
      writeFileSync(notInstalled, "Package: kiri-lite\nStatus: install ok not-installed\nVersion: 6.6.6-4\n");
      const readNotInstalled = readInstalledVersion("kiri", { dpkgStatusPath: notInstalled });
      expect(readNotInstalled.status).toBe("source-gap");
      expect(readNotInstalled.version).toBeUndefined();
      const noStatus = join(root, "status-absent");
      writeFileSync(noStatus, "Package: kiri-lite\nVersion: 6.6.6-4\n");
      const readNoStatus = readInstalledVersion("kiri", { dpkgStatusPath: noStatus });
      expect(readNoStatus.status).toBe("source-gap");
      expect(readNoStatus.version).toBeUndefined();
    });
  });

  it("regression: every indeterminable version is source-gap with a detail, across all readers", () => {
    fixture((root) => {
      const badJson = join(root, "bad");
      mkdirSync(badJson, { recursive: true });
      writeFileSync(join(badJson, "package.json"), "{not json\n");
      const reads = [
        readInstalledVersion("codex", {}),
        readInstalledVersion("codex", { packageDir: join(root, "missing") }),
        readInstalledVersion("codex", { packageDir: badJson }),
        readInstalledVersion("vibe", { sitePackagesDir: join(root, "missing-site") }),
        readInstalledVersion("kiri", { dpkgStatusPath: join(root, "missing-status") }),
      ];
      for (const read of reads) {
        expect(read.status).toBe("source-gap");
        expect(read.version).toBeUndefined();
        expect(read.detail).toBeTruthy();
      }
    });
  });
});

// Fictitious channel names and documents only.
const w3Policy = (doc: Record<string, unknown>): CliUpgradePolicyDocument =>
  parseCliUpgradePolicy(JSON.stringify({ schema: "h2a.cli-upgrade-policy.v1", ...doc })).policy;

describe("installed-channel reader (W3, #838)", () => {
  it("an undeterminable channel gives source-gap, never a guess of latest", () => {
    for (const cli of ["claude", "codex", "h2a"] as const) {
      const read = readInstalledChannel(cli, CLI_UPGRADE_POLICY_BASE);
      expect(read).toMatchObject({ cli, status: "source-gap", configuredChannel: "installed" });
      expect(read.channel).toBeUndefined();
      expect(read.origin).toBeUndefined();
      expect(read.detail).toBeTruthy();
      expect(Object.isFrozen(read)).toBe(true);
    }
  });

  it("gives source-gap for muse and agy whatever channel is configured", () => {
    const policy = w3Policy({
      schema: "h2a.cli-upgrade-policy.v1", default: { channel: "installed" },
      cli: { muse: { channel: "muse-stable" }, agy: { channel: "latest" } },
    });
    expect(readInstalledChannel("muse", policy)).toMatchObject({ status: "source-gap", configuredChannel: "muse-stable" });
    expect(readInstalledChannel("agy", policy)).toMatchObject({ status: "source-gap", configuredChannel: "latest" });
    expect(readInstalledChannel("muse", CLI_UPGRADE_POLICY_BASE).channel).toBeUndefined();
    expect(readInstalledChannel("agy", CLI_UPGRADE_POLICY_BASE).channel).toBeUndefined();
  });

  it("resolves an explicit policy channel: default, then per-CLI override wins", () => {
    const policy = w3Policy({ default: { channel: "latest" }, cli: { claude: { channel: "stable" } } });
    expect(readInstalledChannel("claude", policy)).toMatchObject({
      status: "ok", channel: "stable", configuredChannel: "stable", origin: "policy",
    });
    expect(readInstalledChannel("codex", policy)).toMatchObject({
      status: "ok", channel: "latest", configuredChannel: "latest", origin: "policy",
    });
    const nextDefault = w3Policy({ default: { channel: "next" } });
    expect(readInstalledChannel("h2a", nextDefault).channel).toBe("next");
    expect(readInstalledChannel("h2a", nextDefault).status).toBe("ok");
  });

  it("refuses an explicit channel the source does not follow, instead of substituting another", () => {
    const policy = w3Policy({ default: { channel: "installed" }, cli: { claude: { channel: "beta" } } });
    const read = readInstalledChannel("claude", policy);
    expect(read).toMatchObject({ status: "source-gap", configuredChannel: "beta" });
    expect(read.channel).toBeUndefined();
    const codexNext = w3Policy({ cli: { codex: { channel: "next" } } });
    expect(readInstalledChannel("codex", codexNext).status).toBe("source-gap");
    expect(readInstalledChannel("codex", codexNext).channel).toBeUndefined();
  });

  it("regression: a present but invalid override is source-gap, never replaced by the valid default", () => {
    const document = { ...w3Policy({ default: { channel: "latest" } }), cli: { claude: { channel: null } } };
    const forged = document as unknown as CliUpgradePolicyDocument;
    const read = readInstalledChannel("claude", forged);
    expect(read).toMatchObject({ cli: "claude", status: "source-gap", configuredChannel: "" });
    expect(read.channel).toBeUndefined();
    expect(read.origin).toBeUndefined();
    expect(read.detail).toBeTruthy();
    expect(readInstalledChannel("codex", forged)).toMatchObject({ status: "ok", channel: "latest", origin: "policy" });
  });

  it("resolves installed on a sole-track source (pypi, apt) and refuses a name there", () => {
    for (const cli of ["vibe", "kiri"] as const) {
      const read = readInstalledChannel(cli, CLI_UPGRADE_POLICY_BASE);
      expect(read).toMatchObject({ cli, status: "ok", configuredChannel: "installed", origin: "sole-track" });
      expect(read.channel).toBeUndefined();
    }
    const named = w3Policy({ cli: { vibe: { channel: "latest" }, kiri: { channel: "stable" } } });
    expect(readInstalledChannel("vibe", named).status).toBe("source-gap");
    expect(readInstalledChannel("kiri", named).status).toBe("source-gap");
  });

  it("gives source-gap for an unknown CLI and for a hostile policy shape, without throwing", () => {
    expect(readInstalledChannel("no-such-cli" as CliName, CLI_UPGRADE_POLICY_BASE)).toMatchObject({ status: "source-gap" });
    for (const hostile of [null, {}, { default: { channel: 42 } }, { cli: { codex: { channel: "" } } }, "latest", 7]) {
      const read = readInstalledChannel("codex", hostile as unknown as CliUpgradePolicyDocument);
      expect(read.status).toBe("source-gap");
      expect(read.channel).toBeUndefined();
      expect(read.detail).toBeTruthy();
    }
  });

  it("uses no network and no process execution anywhere in the reader module", () => {
    const source = readFileSync(fileURLToPath(new URL("./upgrade-watch.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/node:child_process|node:https?|\bfetch\s*\(|\bexecFile\s*\(|\bexecSync\s*\(|\bspawnSync\s*\(|(?<![\w.])exec\s*\(/);
  });
});

// W4: the running identity of ONE registry session, from the exe link and the
// Claude session file. Fictitious versions and paths only.
const SESSION_START = 1_700_000_000_000;
const CLAUDE_EXE = "/host/.local/share/claude/versions/2.1.346/claude";
const TARGET = { cli: "claude", pid: 4242, startTime: SESSION_START, sessionsDir: "/claude-sessions" } as const;
const SESSION_PATH = "/claude-sessions/4242.json";

const EXE_PATH = "/proc/4242/exe";
const STAT_PATH = "/proc/4242/stat";
const START_TICKS = "5100000";
/** One `/proc/<pid>/stat` line: `comm` in parentheses, then field 22 is `starttime`. */
const statLine = (ticks: string): string =>
  `4242 (claude) S 1 4242 4242 0 -1 4194304 0 0 0 0 1 2 0 0 20 0 1 0 ${ticks} 0 0`;

/** In-memory disk: `/proc/<pid>/exe` symlinks and files. Nothing is written. */
function identityDisk(
  links: Readonly<Record<string, string>>,
  files: Readonly<Record<string, string>>,
  stats: Readonly<Record<string, string>> = { [STAT_PATH]: statLine(START_TICKS) },
): RunningIdentityFs {
  const key = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "");
  const read = (table: Readonly<Record<string, string>>, path: string) => {
    const hit = table[key(path)];
    if (hit === undefined) throw new Error(`ENOENT: ${path}`);
    return hit;
  };
  const table = { ...stats, ...files };
  return { readlinkSync: (path) => read(links, path), readFileSync: (path) => read(table, path) };
}

/** Disk whose `/proc/<pid>/stat` answers one start after the other: the pid is
 * reused between the two probes of a single collection. */
function shiftingStatDisk(answers: readonly (string | null)[], exePath: string = CLAUDE_EXE): RunningIdentityFs {
  const disk = identityDisk({ [EXE_PATH]: exePath }, { [SESSION_PATH]: sessionFile() }, {});
  let seen = 0;
  return {
    readlinkSync: disk.readlinkSync,
    readFileSync: (path) => {
      if (path !== STAT_PATH) return disk.readFileSync(path);
      const answer = answers[Math.min(seen, answers.length - 1)] ?? null;
      seen += 1;
      if (answer === null) throw new Error(`ENOENT: ${path}`);
      return statLine(answer);
    },
  };
}

const sessionFile = (fields: Readonly<Record<string, unknown>> = {}): string =>
  JSON.stringify({
    pid: 4242, procStart: SESSION_START, sessionId: "sess-1", cwd: "/work",
    version: "2.1.346", kind: "interactive", status: "idle", ...fields,
  });

describe("upgrade watch running identity, fenced (W4, #838)", () => {
  it("contradictory sources give unknown, never the louder version", () => {
    const read = readRunningIdentity(TARGET, identityDisk(
      { "/proc/4242/exe": CLAUDE_EXE },
      { [SESSION_PATH]: sessionFile({ version: "2.1.339" }) },
    ));
    expect(read.status).toBe("unknown");
    expect(read.version).toBeUndefined();
    expect(read.evidence).toBeUndefined();
    expect(read.detail).toContain("2.1.339");
    // The fence held, so the resume target stands on its own (A1.1 vs A1.4).
    expect(read.sessionId).toBe("sess-1");
  });

  it("a procStart mismatch gives unknown, because the pid was reused", () => {
    const read = readRunningIdentity(TARGET, identityDisk(
      { "/proc/4242/exe": CLAUDE_EXE },
      { [SESSION_PATH]: sessionFile({ procStart: SESSION_START + 600_000 }) },
    ));
    expect(read.status).toBe("unknown");
    expect(read.version).toBeUndefined();
    expect(read.sessionId).toBeUndefined();
    expect(read.detail).toBeTruthy();
  });

  it("agrees with the exe path when both sources name the same version", () => {
    const read = readRunningIdentity(TARGET, identityDisk(
      { "/proc/4242/exe": CLAUDE_EXE },
      { [SESSION_PATH]: sessionFile() },
    ));
    expect(read).toMatchObject({
      cli: "claude", pid: 4242, status: "ok", version: "2.1.346",
      evidence: "exe-path", exePath: CLAUDE_EXE, sessionId: "sess-1", sessionKind: "interactive",
    });
  });

  it("reads the session file as the only source when the exe path carries no version", () => {
    const npmExe = "/host/node_modules/@anthropic-ai/claude-code/cli.js";
    const read = readRunningIdentity(TARGET, identityDisk(
      { "/proc/4242/exe": npmExe },
      { [SESSION_PATH]: sessionFile() },
    ));
    expect(read).toMatchObject({ status: "ok", version: "2.1.346", evidence: "session-file", sessionId: "sess-1" });
  });

  it("keeps a fenced conversation id but no version when the exe link is deleted", () => {
    const read = readRunningIdentity(TARGET, identityDisk(
      { "/proc/4242/exe": `${CLAUDE_EXE} (deleted)` },
      { [SESSION_PATH]: sessionFile() },
    ));
    expect(read).toMatchObject({ status: "exe-replaced", exePath: CLAUDE_EXE, sessionId: "sess-1" });
    expect(read.version).toBeUndefined();
  });

  it("refuses a session file that describes another pid, and ignores an unusable procStart", () => {
    const otherPid = readRunningIdentity(TARGET, identityDisk(
      { "/proc/4242/exe": CLAUDE_EXE },
      { [SESSION_PATH]: sessionFile({ pid: 4243 }) },
    ));
    expect(otherPid).toMatchObject({ status: "unknown" });
    expect(otherPid.sessionId).toBeUndefined();
    // An unusable procStart is silence, not a disagreement: the conversation id
    // is withheld and the exe path keeps the version.
    const noStart = readRunningIdentity(TARGET, identityDisk(
      { "/proc/4242/exe": CLAUDE_EXE },
      { [SESSION_PATH]: sessionFile({ procStart: "not-an-instant" }) },
    ));
    expect(noStart).toMatchObject({ status: "ok", version: "2.1.346", evidence: "exe-path" });
    expect(noStart.sessionId).toBeUndefined();
    expect(noStart.detail).toBeTruthy();
  });

  it("stays on the exe path with no conversation id when the session file is missing", () => {
    const read = readRunningIdentity(TARGET, identityDisk({ "/proc/4242/exe": CLAUDE_EXE }, {}));
    expect(read).toMatchObject({ status: "ok", version: "2.1.346", evidence: "exe-path" });
    expect(read.sessionId).toBeUndefined();
    expect(read.detail).toBeTruthy();
  });

  it("gives unknown, never a guess, for a vanished link and a versionless cli", () => {
    const gone = readRunningIdentity(TARGET, identityDisk({}, { [SESSION_PATH]: sessionFile() }));
    expect(gone).toMatchObject({ status: "unknown" });
    const broken = readRunningIdentity(TARGET, identityDisk(
      { "/proc/4242/exe": CLAUDE_EXE },
      { [SESSION_PATH]: "{not json\n" },
    ));
    expect(broken).toMatchObject({ status: "ok", version: "2.1.346" });
    expect(broken.sessionId).toBeUndefined();
    const codex = readRunningIdentity(
      { cli: "codex", pid: 4242, startTime: SESSION_START },
      identityDisk({ "/proc/4242/exe": "/host/bin/codex" }, {}),
    );
    expect(codex).toMatchObject({ status: "unknown" });
    expect(codex.version).toBeUndefined();
    const unpinned = readRunningIdentity({ cli: "claude", pid: 0, startTime: SESSION_START }, identityDisk({}, {}));
    expect(unpinned).toMatchObject({ status: "unknown" });
  });
});

// #870 review: the fence must lock the LIVING process, at native precision, and
// judge contradictions before the optional fields or the exe-replaced verdict.
const CODEX = { cli: "codex", pid: 4242, startTime: SESSION_START } as const;

describe("upgrade watch running identity, live start lock (#870 review)", () => {
  it("regression: gives unknown, not ok, when the living start cannot be read", () => {
    const read = readRunningIdentity(TARGET, identityDisk(
      { [EXE_PATH]: CLAUDE_EXE },
      { [SESSION_PATH]: sessionFile() },
      {},
    ));
    expect(read.status).toBe("unknown");
    expect(read.version).toBeUndefined();
    expect(read.evidence).toBeUndefined();
    expect(read.detail).toContain(STAT_PATH);
    expect(read.sessionId).toBeUndefined();
  });

  it("regression: gives unknown when the start moves between the two probes, so a reused pid never reads ok", () => {
    const read = readRunningIdentity(TARGET, shiftingStatDisk([START_TICKS, "5100001"]));
    expect(read.status).toBe("unknown");
    expect(read.version).toBeUndefined();
    expect(read.sessionId).toBeUndefined();
    expect(read.detail).toContain("5100001");
  });

  it("regression: locks the living start for codex too, which has no session file to fence against", () => {
    const unverified = readRunningIdentity(CODEX, identityDisk({ [EXE_PATH]: "/host/bin/codex" }, {}, {}));
    expect(unverified.status).toBe("unknown");
    expect(unverified.detail).toContain(STAT_PATH);
    const moved = readRunningIdentity(CODEX, shiftingStatDisk([START_TICKS, "5100002"], "/host/bin/codex"));
    expect(moved.status).toBe("unknown");
    expect(moved.detail).toContain("5100002");
  });
});

describe("upgrade watch running identity, start precision and contradictions (#870 review)", () => {
  it("regression: one millisecond or one second of drift already breaks the fence", () => {
    for (const drift of [1, 1_000, 1_999]) {
      const read = readRunningIdentity(TARGET, identityDisk(
        { [EXE_PATH]: CLAUDE_EXE },
        { [SESSION_PATH]: sessionFile({ procStart: SESSION_START + drift }) },
      ));
      expect(read.status).toBe("unknown");
      expect(read.version).toBeUndefined();
      expect(read.sessionId).toBeUndefined();
      expect(read.detail).toContain(String(SESSION_START + drift));
    }
  });

  it("regression: judges a contradicting pid or start even when sessionId is absent", () => {
    const noId = (fields: Readonly<Record<string, unknown>>) => readRunningIdentity(TARGET, identityDisk(
      { [EXE_PATH]: CLAUDE_EXE },
      { [SESSION_PATH]: sessionFile({ sessionId: undefined, ...fields }) },
    ));
    const otherPid = noId({ pid: 4243 });
    expect(otherPid.status).toBe("unknown");
    expect(otherPid.version).toBeUndefined();
    const otherStart = noId({ procStart: SESSION_START + 60_000 });
    expect(otherStart.status).toBe("unknown");
    expect(otherStart.version).toBeUndefined();
    expect(otherStart.sessionId).toBeUndefined();
  });

  it("regression: an absent pid or procStart can never declare the session locked", () => {
    const noPid = readRunningIdentity(TARGET, identityDisk(
      { [EXE_PATH]: CLAUDE_EXE },
      { [SESSION_PATH]: sessionFile({ pid: undefined }) },
    ));
    expect(noPid).toMatchObject({ status: "ok", version: "2.1.346", evidence: "exe-path" });
    expect(noPid.sessionId).toBeUndefined();
    expect(noPid.detail).toBeTruthy();
    const noStart = readRunningIdentity(TARGET, identityDisk(
      { [EXE_PATH]: CLAUDE_EXE },
      { [SESSION_PATH]: sessionFile({ procStart: undefined }) },
    ));
    expect(noStart).toMatchObject({ status: "ok", version: "2.1.346" });
    expect(noStart.sessionId).toBeUndefined();
  });

  it("regression: only the attested claude versions layout names a version, whatever the cli or location", () => {
    const codex = readRunningIdentity(CODEX, identityDisk({ [EXE_PATH]: "/opt/whatever/versions/9.9.9/codex" }, {}));
    expect(codex.status).toBe("unknown");
    expect(codex.version).toBeUndefined();
    const displaced = readRunningIdentity(TARGET, identityDisk({ [EXE_PATH]: "/opt/versions/2.1.346/tools/claude" }, {}));
    expect(displaced.status).toBe("unknown");
    expect(displaced.version).toBeUndefined();
    const native = readRunningIdentity(TARGET, identityDisk({ [EXE_PATH]: "/host/.local/share/claude/versions/2.1.346" }, {}));
    expect(native).toMatchObject({ status: "ok", version: "2.1.346", evidence: "exe-path" });
  });

  it("regression: a version contradiction outranks exe-replaced", () => {
    const contradicted = readRunningIdentity(TARGET, identityDisk(
      { [EXE_PATH]: `${CLAUDE_EXE} (deleted)` },
      { [SESSION_PATH]: sessionFile({ version: "2.1.339" }) },
    ));
    expect(contradicted.status).toBe("unknown");
    expect(contradicted.version).toBeUndefined();
    expect(contradicted.detail).toContain("2.1.339");
    expect(contradicted.sessionId).toBe("sess-1");
    const agreed = readRunningIdentity(TARGET, identityDisk(
      { [EXE_PATH]: `${CLAUDE_EXE} (deleted)` },
      { [SESSION_PATH]: sessionFile() },
    ));
    expect(agreed).toMatchObject({ status: "exe-replaced", exePath: CLAUDE_EXE });
    expect(agreed.version).toBeUndefined();
  });
});

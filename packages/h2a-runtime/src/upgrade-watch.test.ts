import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  CLI_SOURCES,
  cliSource,
  compareSemver,
  compareToChannels,
  readInstalledVersion,
  relationToChannel,
  type CliName,
} from "./upgrade-watch.js";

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
      expect(readInstalledVersion("claude", { packageDir: join(root, "codex-pkg") }).status).toBe("unreadable");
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

  it("reports absence and unreadable metadata instead of guessing a version", () => {
    fixture((root) => {
      expect(readInstalledVersion("codex", {})).toMatchObject({ status: "not-found" });
      expect(readInstalledVersion("codex", { packageDir: join(root, "missing") }).status).toBe("not-found");
      const badJson = join(root, "bad"); mkdirSync(badJson, { recursive: true });
      writeFileSync(join(badJson, "package.json"), "{not json\n");
      expect(readInstalledVersion("codex", { packageDir: badJson }).status).toBe("unreadable");
      packageJson(join(root, "badver"), "@openai/codex", "not-a-version");
      expect(readInstalledVersion("codex", { packageDir: join(root, "badver") }).status).toBe("unreadable");
      mkdirSync(join(root, "empty-site"), { recursive: true });
      expect(readInstalledVersion("vibe", { sitePackagesDir: join(root, "empty-site") }).status).toBe("not-found");
      const status = join(root, "dpkg-status");
      writeFileSync(status, "Package: other-tool\nVersion: 1.0.0-1\n");
      expect(readInstalledVersion("kiri", { dpkgStatusPath: status }).status).toBe("not-found");
      expect(readInstalledVersion("kiri", { dpkgStatusPath: join(root, "missing") }).status).toBe("not-found");
    });
  });
});

#!/usr/bin/env node
/**
 * Local release-prep helper for `h2a`.
 *
 * Drives the manual portion of the tag-driven release flow documented in
 * `docs/release.md`:
 *
 *   1. Verify `npm run typecheck` and `npm test` succeed.
 *   2. Bump the version in
 *        - `package.json` (root, private)
 *        - `package-lock.json`
 *        - `packages/h2a/package.json` (also aligns the
 *          `@sentropic/track` dependency pin to `X.Y.Z`)
 *        - `packages/h2a/.claude-plugin/plugin.json` and
 *          `packages/h2a/.codex-plugin/plugin.json`
 *        - `packages/h2a-cli/package.json` (also aligns the
 *          `@sentropic/h2a` dependency pin to `X.Y.Z`)
 *        - `packages/h2a-runtime/package.json` (heavy runtime, lockstep)
 *        - `packages/track/package.json` (record-only system of record, lockstep)
 *        - `packages/cli/package.json` (private CLI dependency pins)
 *        - `scripts/smoke-artifact.mjs` (rewrites the `PINNED_RUNTIME_VERSION`
 *          literal to `X.Y.Z`, still a literal — never the tree version)
 *   3. Stage and commit those package files with `release: vX.Y.Z` on a
 *      branch, never on `main` (`main` is PR-only, admins included):
 *        - launched from `main`: switches to a new `release/vX.Y.Z` branch;
 *        - launched from another branch (e.g. the feature branch, see
 *          `docs/governance/agent-release-policy.md`): commits there;
 *        - detached HEAD: refused.
 *   4. Print the manual next steps: push the branch, `gh pr create`, wait
 *      for green CI, merge, then `git fetch`, create the annotated tag
 *      `vX.Y.Z` on the MERGED commit once verified on `origin/main`
 *      (signed only if `git config commit.gpgsign` is true), push the tag.
 *
 * No tag is created locally: a squash or rebase merge rewrites the commit, so
 * a pre-merge tag would point outside `main` (and `release.yml` refuses a
 * tag that is not on `origin/main`). The publish itself happens in CI
 * (`.github/workflows/release.yml`), gated on the tag push. Nothing in this
 * script touches the network.
 *
 * Usage:
 *
 *   npm run release -- --version 0.2.0
 *   node scripts/release.mjs --version 0.2.0 --dry-run
 *
 * Pure helpers (`parseVersion`, `bumpPackageJsonContent`,
 * `bumpPackageLockContent`, `bumpSmokeArtifactPinContent`, `gitStatusIsClean`,
 * `resolveReleaseBranch`, `planReleaseGitSteps`, `formatNextSteps`) are
 * exported so the unit-test suite can exercise them without spawning a
 * subprocess.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { checkPluginContentVersionBump } from "./check-plugin-version.mjs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

/**
 * The packaged-artifact smoke (`scripts/smoke-artifact.mjs`) proves the
 * candidate against a `PINNED_RUNTIME_VERSION` literal (SPEC 0.98.5 R8.3(4)):
 * the proof must compare against a literal, never against the tree's own
 * version. Every `npm run release -- --version <version>` therefore rewrites
 * that literal as part of the bump, so the pin can never be forgotten
 * on the next release train.
 */
const SMOKE_PIN_FILE = "scripts/smoke-artifact.mjs";
const PRIVATE_CLI_LOCK_KEY = "packages/cli";
const PRIVATE_CLI_MANIFEST = `${PRIVATE_CLI_LOCK_KEY}/package.json`;
const MCP_CENTRAL_DESCRIPTOR_FILE = "packages/h2a/src/runtime/mcp-central-descriptor.js";
const BRIDGE_LOCK_FILE = "packages/h2a/src/registry/bridge-lock.ts";
// D3: on the thin host the prior-digest table lives in its own h2a-owned
// file (bridge-lock.ts moved to cluster-mesh and no longer carries data).
// Prefer it when present; pre-thin trees keep appending to bridge-lock.ts.
const PRIOR_SHIPPED_ENTRY_DIGESTS_FILE = "packages/h2a/src/registry/prior-shipped-entry-digests.ts";
const SHIPPED_ENTRY_DIGESTS_FILE = "packages/h2a/src/registry/shipped-entry-digests.ts";
const REGISTRY_ENTRY_FILES = [
  "packages/h2a/registry/entries.v1.json",
  "packages/track/registry/entries.v1.json"
];

const PACKAGE_FILES = [
  "package.json",
  "package-lock.json",
  "packages/h2a/package.json",
  "packages/h2a/.claude-plugin/plugin.json",
  "packages/h2a/.codex-plugin/plugin.json",
  "packages/h2a-cli/package.json",
  "packages/h2a-runtime/package.json",
  "packages/track/package.json",
  SMOKE_PIN_FILE
];

const CORE_PACKAGE_NAME = "@sentropic/h2a";

/**
 * Public siblings must resolve to the exact same release, including peers.
 * A caret admits newer runtimes whose imports may be absent from an older core.
 */
const LOCKSTEP_DEP_NAMES = [
  CORE_PACKAGE_NAME,
  "@sentropic/h2a-cli",
  "@sentropic/track",
  "@sentropic/h2a-runtime"
];

/**
 * Workspace lockfile keys (under `.packages`) whose `version` mirrors a
 * published manifest and must be bumped in lockstep. `""` is the private root.
 */
const LOCKSTEP_LOCK_KEYS = [
  "",
  "packages/h2a",
  "packages/h2a-cli",
  "packages/h2a-runtime",
  "packages/track"
];

const STRICT_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;

/**
 * Parse a strict SemVer "X.Y.Z" into its numeric components. Throws on any
 * deviation (extra prefix, pre-release suffix, missing component).
 *
 * @param {string} value - The version literal, e.g. `"0.2.0"`.
 * @returns {{ major: number, minor: number, patch: number }}
 */
export function parseVersion(value) {
  if (typeof value !== "string") {
    throw new TypeError(
      `parseVersion: expected a string version, got ${typeof value}`
    );
  }
  const match = STRICT_VERSION_RE.exec(value);
  if (!match) {
    throw new Error(
      `parseVersion: "${value}" is not a strict X.Y.Z SemVer triple (no leading zeros, pre-release, or build metadata allowed in release tags).`
    );
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3])
  };
}

/**
 * Parse a release or release-candidate version (`X.Y.Z` or `X.Y.Z-rc.N`).
 *
 * @param {string} value - Target release version, e.g. `"0.2.0"` or `"0.2.0-rc.1"`.
 * @returns {{ major: number, minor: number, patch: number, rc: number | null }}
 */
export function parseReleaseVersion(value) {
  if (typeof value !== "string") {
    throw new TypeError(
      `parseReleaseVersion: expected a string version, got ${typeof value}`
    );
  }
  const match = RELEASE_VERSION_RE.exec(value);
  if (!match) {
    throw new Error(
      `parseReleaseVersion: "${value}" must be X.Y.Z or X.Y.Z-rc.N (no leading zeros, other pre-release tag, or build metadata).`
    );
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    rc: match[4] !== undefined ? Number(match[4]) : null
  };
}

/**
 * Bump a parsed `package.json` JSON string to `newVersion`. Pure: takes a
 * JSON string in, returns a JSON string out (with the trailing newline
 * preserved if the input had one).
 *
 * Side-effects on the parsed object:
 * - Sets `.version` to `newVersion` unless `bumpVersion` is false.
 * - For every lockstep sibling in `.dependencies` or `.peerDependencies` (see
 *   `LOCKSTEP_DEP_NAMES`), rewrites the requirement to
 *   exact `newVersion` so npm cannot mix releases.
 *
 * @param {string} jsonContent - Raw JSON content of a `package.json` file.
 * @param {string} newVersion - Target version, validated by `parseReleaseVersion`.
 * @param {{ bumpVersion?: boolean }} options
 * @returns {string} The updated JSON string (pretty-printed, 2-space indent).
 */
export function bumpPackageJsonContent(jsonContent, newVersion, { bumpVersion = true } = {}) {
  parseReleaseVersion(newVersion); // validate
  const trailingNewline = jsonContent.endsWith("\n");
  const parsed = JSON.parse(jsonContent);
  if (bumpVersion) parsed.version = newVersion;
  bumpLockstepDependencyPins(parsed, newVersion);
  const out = JSON.stringify(parsed, null, 2);
  return trailingNewline ? `${out}\n` : out;
}

function bumpLockstepDependencyPins(pkg, newVersion) {
  for (const field of ["dependencies", "peerDependencies"]) {
    const declared = pkg[field];
    if (!declared || typeof declared !== "object") continue;
    for (const dep of LOCKSTEP_DEP_NAMES) {
      if (Object.prototype.hasOwnProperty.call(declared, dep)) {
        declared[dep] = newVersion;
      }
    }
  }
}

/**
 * Bump the root lockfile entries that mirror the workspace package versions.
 * `npm ci` in the tag workflow consumes this file, so the release commit must
 * keep it in sync with the package manifests instead of relying on a later
 * install command to repair it.
 *
 * @param {string} jsonContent - Raw root `package-lock.json` content.
 * @param {string} newVersion - Target version, validated by `parseReleaseVersion`.
 * @returns {string} The updated JSON string (pretty-printed, 2-space indent).
 */
export function bumpPackageLockContent(jsonContent, newVersion) {
  parseReleaseVersion(newVersion); // validate
  const trailingNewline = jsonContent.endsWith("\n");
  const parsed = JSON.parse(jsonContent);
  parsed.version = newVersion;

  const packages =
    parsed.packages && typeof parsed.packages === "object"
      ? parsed.packages
      : undefined;
  if (packages) {
    for (const key of LOCKSTEP_LOCK_KEYS) {
      if (packages[key] && typeof packages[key] === "object") {
        packages[key].version = newVersion;
      }
    }
    // The private CLI consumes lockstep packages and keeps its own version.
    for (const key of [...LOCKSTEP_LOCK_KEYS, PRIVATE_CLI_LOCK_KEY]) {
      if (key === "") continue;
      const pkg = packages[key];
      if (!pkg || typeof pkg !== "object") continue;
      bumpLockstepDependencyPins(pkg, newVersion);
    }
  }

  const out = JSON.stringify(parsed, null, 2);
  return trailingNewline ? `${out}\n` : out;
}

/**
 * Rewrite the `PINNED_RUNTIME_VERSION` literal in `scripts/smoke-artifact.mjs`
 * to `newVersion`. Pure: takes the script source in, returns the script
 * source out, byte-identical except for the quoted value on the single
 * declaration line. Only that line is touched: SPEC identifiers (e.g.
 * `SPEC 0.98.5 R8.3(4)`) and the failure messages that interpolate the
 * constant keep their text, and no manifest read or tree-version lookup is
 * introduced — the pin stays a literal, per SPEC 0.98.5 R8.3(4).
 *
 * @param {string} jsContent - Raw `scripts/smoke-artifact.mjs` content.
 * @param {string} newVersion - Target version, validated by `parseReleaseVersion`.
 * @returns {string} The updated script source.
 */
export function bumpSmokeArtifactPinContent(jsContent, newVersion) {
  parseReleaseVersion(newVersion); // validate
  const matches = jsContent.match(/^const PINNED_RUNTIME_VERSION = '[^']*'$/gm);
  const count = matches ? matches.length : 0;
  if (count !== 1) {
    throw new Error(
      `bumpSmokeArtifactPinContent: expected exactly one \`const PINNED_RUNTIME_VERSION = 'X.Y.Z'\` declaration, found ${count} — the smoke script moved its pin.`
    );
  }
  return jsContent.replace(
    /^const PINNED_RUNTIME_VERSION = '[^']*'$/m,
    `const PINNED_RUNTIME_VERSION = '${newVersion}'`
  );
}

/**
 * Rewrite `embeddedPackageVersion` in `packages/h2a/src/runtime/mcp-central-descriptor.js`
 * to `newVersion`, leaving `embeddedTools` and every other byte untouched.
 *
 * @param {string} jsContent - Raw `mcp-central-descriptor.js` content.
 * @param {string} newVersion - Target version, validated by `parseReleaseVersion`.
 * @returns {string} The updated script source.
 */
export function bumpMcpCentralDescriptorContent(jsContent, newVersion) {
  parseReleaseVersion(newVersion);
  const matches = jsContent.match(/^export const embeddedPackageVersion = "[^"]*";$/gm);
  const count = matches ? matches.length : 0;
  if (count !== 1) {
    throw new Error(
      `bumpMcpCentralDescriptorContent: expected exactly one \`export const embeddedPackageVersion = "...";\` declaration, found ${count}.`
    );
  }
  return jsContent.replace(
    /^export const embeddedPackageVersion = "[^"]*";$/m,
    `export const embeddedPackageVersion = ${JSON.stringify(newVersion)};`
  );
}

/**
 * Insert prior shipped entry digest records into `PRIOR_SHIPPED_ENTRY_DIGESTS`
 * when absent. Content-based: the caller picks the file that carries the
 * table (`prior-shipped-entry-digests.ts` on the thin host, D3;
 * `bridge-lock.ts` on pre-thin trees).
 *
 * @param {string} tsContent - Raw source carrying `PRIOR_SHIPPED_ENTRY_DIGESTS`.
 * @param {Array<{ id: string, packageName: string, packageVersion: string, digest: string }>} records
 * @returns {string} Updated source.
 */
export function appendPriorShippedDigestsContent(tsContent, records) {
  if (!Array.isArray(records) || records.length === 0) return tsContent;
  const mapHeader = "export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map([";
  const startIdx = tsContent.indexOf(mapHeader);
  if (startIdx === -1) {
    throw new Error("appendPriorShippedDigestsContent: PRIOR_SHIPPED_ENTRY_DIGESTS declaration not found");
  }
  const bodyStart = startIdx + mapHeader.length;
  const endMarker = "\n]);";
  const endIdx = tsContent.indexOf(endMarker, bodyStart);
  if (endIdx === -1) {
    throw new Error("appendPriorShippedDigestsContent: PRIOR_SHIPPED_ENTRY_DIGESTS closing delimiter not found");
  }
  let body = tsContent.slice(bodyStart, endIdx);
  for (const rec of records) {
    if (body.includes(JSON.stringify(rec.digest))) continue;
    const entryLine = `  [${JSON.stringify(rec.digest)}, { id: ${JSON.stringify(rec.id)}, packageName: ${JSON.stringify(rec.packageName)}, packageVersion: ${JSON.stringify(rec.packageVersion)} }]`;
    const sectionMatch = new RegExp(`^([ \\t]*// ${rec.id.replaceAll(".", "\\.")}\\b[^\\n]*)$`, "m").exec(body);
    if (sectionMatch) {
      const insertAt = sectionMatch.index + sectionMatch[0].length;
      const after = body.slice(insertAt);
      const needsComma = /\n\s*\[/.test(after);
      body = `${body.slice(0, insertAt)}\n${entryLine}${needsComma ? "," : ""}${after}`;
    } else {
      const hasEntries = /^\s*\[/m.test(body);
      body = `\n${entryLine}${hasEntries ? "," : ""}${body}`;
    }
  }
  return `${tsContent.slice(0, bodyStart)}${body}${tsContent.slice(endIdx)}`;
}

const IGNORED_UNTRACKED_FILES = new Set([".h2a-lane.json"]);

/** @param {string} porcelainOutput */
export function gitStatusIsClean(porcelainOutput) {
  const lines = porcelainOutput
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length > 0)
    .filter((line) => !(line.startsWith("?? ") && IGNORED_UNTRACKED_FILES.has(line.slice(3))));
  return lines.length === 0;
}

const MAIN_BRANCH = "main";

/**
 * Decide on which branch the version commit lands. `main` is PR-only, so a
 * run from `main` moves to a fresh `release/v<version>` branch; any other
 * branch is kept (the bump may ride in the feature PR itself). A detached HEAD
 * is refused because there would be no branch to open a PR from.
 *
 * @param {string} currentBranch - Output of `git rev-parse --abbrev-ref HEAD`.
 * @param {string} newVersion - Target version, validated by `parseReleaseVersion`.
 * @returns {{ branch: string, create: boolean }}
 */
export function resolveReleaseBranch(currentBranch, newVersion) {
  parseReleaseVersion(newVersion); // validate
  const current = (currentBranch ?? "").trim();
  if (current === "" || current === "HEAD") {
    throw new Error(
      "detached HEAD — check out main (a release/vX.Y.Z branch is created) or the feature branch first."
    );
  }
  if (current === MAIN_BRANCH) {
    return { branch: `release/v${newVersion}`, create: true };
  }
  return { branch: current, create: false };
}

/**
 * Local git steps run after the bump: optional branch switch, stage, commit.
 * Deliberately no `git tag` (the tag goes on the merged commit) and no push.
 *
 * @param {{ version: string, currentBranch: string }} input
 * @returns {{ branch: string, steps: Array<{ label: string, command: string, args: string[] }> }}
 */
export function planReleaseGitSteps({ version, currentBranch }) {
  const { branch, create } = resolveReleaseBranch(currentBranch, version);
  const tag = `v${version}`;
  const steps = [];
  if (create) {
    steps.push({
      label: `Create release branch ${branch} (main is PR-only)`,
      command: "git",
      args: ["switch", "-c", branch]
    });
  }
  const stageFiles = [
    ...releasePackageFiles(REPO_ROOT),
    ...REGISTRY_ENTRY_FILES.filter((rel) => existsSync(join(REPO_ROOT, rel))),
    ...(existsSync(join(REPO_ROOT, SHIPPED_ENTRY_DIGESTS_FILE)) ? [SHIPPED_ENTRY_DIGESTS_FILE] : []),
    ...(existsSync(join(REPO_ROOT, PRIOR_SHIPPED_ENTRY_DIGESTS_FILE)) ? [PRIOR_SHIPPED_ENTRY_DIGESTS_FILE] : []),
    ...(existsSync(join(REPO_ROOT, BRIDGE_LOCK_FILE)) ? [BRIDGE_LOCK_FILE] : [])
  ];
  steps.push({ label: "Stage version bumps", command: "git", args: ["add", ...stageFiles] });
  steps.push({
    label: "Commit version bumps",
    command: "git",
    args: ["commit", "-m", `release: ${tag}`]
  });
  return { branch, steps };
}

/**
 * Manual next steps: branch push -> PR -> green CI -> merge -> fetch ->
 * RC tag on the merged commit -> owner reboot qualification -> stable tag ->
 * explicit stable installation after successful publication.
 *
 * @param {{ version: string, branch: string, signTag?: boolean, focusVersion?: string }} input
 * @returns {string}
 */
export function formatNextSteps({
  version, branch, signTag = false,
  focusVersion = JSON.parse(readFileSync(join(REPO_ROOT, "packages/focus/package.json"), "utf8")).version
}) {
  const isRc = parseReleaseVersion(version).rc !== null;
  const baseVersion = version.split("-")[0];
  const tag = `v${version}`;
  const rcTag = isRc ? tag : `${tag}-rc.1`;
  const stableTag = `v${baseVersion}`;
  const tagFlags = signTag ? "-s -a" : "-a";
  return [
    "",
    "Next steps (manual — nothing in this script touches the network):",
    "",
    "  # 1. Publish the version commit through a PR (main is PR-only; plugin.json updates on Git main for Claude/Codex marketplace)",
    `  git push -u origin ${branch}`,
    `  gh pr create --base main --head ${branch} --fill`,
    "",
    "  # 2. Wait for the required CI checks to be green, then merge",
    `  gh pr checks ${branch} --watch --required`,
    `  gh pr merge ${branch} --merge`,
    "",
    "  # 3. Owner GO: cut an RC on the MERGED commit (never the pre-merge local commit)",
    "  git fetch origin main",
    `  SHA=$(gh pr view ${branch} --json mergeCommit --jq .mergeCommit.oid)`,
    '  git merge-base --is-ancestor "$SHA" origin/main',
    `  git show "$SHA:packages/h2a/package.json" | grep -q '"version": "${version}"'`,
    `  git tag ${tagFlags} ${rcTag} "$SHA" -m "release: ${rcTag}"`,
    `  git push origin ${rcTag}`,
    "  # Wait for the entire RC release.yml run to succeed, including post-publish",
    "  # smoke and release-attestation-<run_attempt> upload.",
    `  gh run list --workflow release.yml --branch ${rcTag}`,
    "",
    "  # 4. On the owner's machine, check next is the intended RC, then install",
    "  npm view @sentropic/h2a dist-tags.next",
    "  npm i -g @sentropic/h2a@next",
    `  # Also qualify @sentropic/focus@${focusVersion}-rc.1 (use the matching rc.N)`,
    "  npm view @sentropic/focus dist-tags.next",
    `  npm install --prefix ./tmp/focus-consumer-test @sentropic/focus@${focusVersion}-rc.1`,
    "  # Perform a REAL machine reboot; verify startup, reconnection and normal work.",
    "  # Record owner acceptance and the RC run URL. If it fails, fix through a PR",
    `  # and bump the next rc.N via \`npm run release -- --version ${baseVersion}-rc.<N>\` so plugin.json updates in Git; never move tags.`,
    "",
    `  # 5. Only after owner acceptance: ${isRc ? `bump plugin.json + packages to ${baseVersion} via PR (npm run release -- --version ${baseVersion}) then tag` : "tag the EXACT SAME merged commit"}`,
    `  git tag ${tagFlags} ${stableTag} "$SHA" -m "release: ${stableTag}"`,
    `  git push origin ${stableTag}`,
    "",
    "  # 6. Wait for the entire stable release.yml run to succeed, then exit the RC",
    `  gh run list --workflow release.yml --branch ${stableTag}`,
    `  npm i -g @sentropic/h2a@${baseVersion}`,
    `  npm install --prefix ./tmp/focus-consumer-test @sentropic/focus@${focusVersion}`,
    "  # h2a upgrade and automatic upgrade reject prerelease versions; install explicitly.",
    "",
    "On tag push, .github/workflows/release.yml runs:",
    "  - tag-on-main gate (refuses a tag not reachable from origin/main)",
    "  - full-history checkout (fetch-depth: 0) + plugin content bump verification (scripts/check-plugin-version.mjs)",
    "  - typecheck + tests",
    "  - stable publication requires a successful RC attestation (same tree or version-manifest-only promotion commit)",
    "  - npm publish --access public via npm Trusted Publishing (six packages; focus and cli versions are independent; RC uses next)",
    "  - post-publish install/doctor smoke; RC attestation after registry verification",
    "  - gh release create --generate-notes",
    ""
  ].join("\n");
}

function parseArgs(argv) {
  const args = { version: undefined, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--version") {
      args.version = argv[i + 1];
      i++;
    } else if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--help" || token === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: npm run release -- --version <X.Y.Z> [--dry-run]",
      "",
      "Runs typecheck + tests, bumps the four lockstep packages to X.Y.Z and",
      "keeps focus and cli at their independent versions. Commits `release: vX.Y.Z` on a branch (release/vX.Y.Z when run from",
      "main; never on main). No tag is created: cut an RC on the merged commit,",
      "qualify it with an owner reboot, then tag stable on the same commit.",
      "Install stable explicitly after publication. Publish happens in CI on tag push",
      "(see .github/workflows/release.yml).",
      ""
    ].join("\n")
  );
}

function runStep(label, command, args, options = {}) {
  process.stdout.write(`\n→ ${label}\n  $ ${command} ${args.join(" ")}\n`);
  if (options.dryRun) {
    process.stdout.write("  (dry-run: skipped)\n");
    return;
  }
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    stdio: "inherit"
  });
  if (result.status !== 0) {
    throw new Error(
      `${label} failed (exit code ${result.status ?? "signal:" + result.signal}).`
    );
  }
}

export function canonicalJsonValue(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Object.is(value, -0) ? "0" : JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonValue(item)).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonValue(value[key])}`).join(",")}}`;
  }
  throw new Error(`release: non-JSON value of type ${typeof value}`);
}

function readPriorRecordFromTag(repoRoot, rel, workingEntry) {
  const currentVersion = workingEntry.publisher.packageVersion;
  parseReleaseVersion(currentVersion);
  const tag = `v${currentVersion}`;
  const result = spawnSync("git", ["show", `refs/tags/${tag}:${rel}`], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024
  });
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.error?.message || `exit ${result.status}`).trim();
    throw new Error(
      `bumpRegistryAndDigestFiles: published tag ${tag} is missing or unreadable for ${rel} (${detail}); cannot derive PRIOR_SHIPPED_ENTRY_DIGESTS without the published tag.`
    );
  }
  let tagParsed;
  try {
    tagParsed = JSON.parse(result.stdout);
  } catch (err) {
    throw new Error(`bumpRegistryAndDigestFiles: invalid JSON in ${tag}:${rel}: ${(err && err.message) || err}`);
  }
  const tagEntry = tagParsed?.entries?.[0];
  if (
    !tagEntry?.publisher ||
    typeof tagEntry.id !== "string" ||
    typeof tagEntry.publisher.packageName !== "string" ||
    typeof tagEntry.publisher.packageVersion !== "string"
  ) {
    throw new Error(`bumpRegistryAndDigestFiles: malformed descriptor entry in ${tag}:${rel}`);
  }
  if (tagEntry.publisher.packageVersion !== currentVersion) {
    throw new Error(
      `bumpRegistryAndDigestFiles: ${tag}:${rel} has packageVersion ${JSON.stringify(tagEntry.publisher.packageVersion)}, expected ${JSON.stringify(currentVersion)}`
    );
  }
  if (
    tagEntry.id !== workingEntry.id ||
    tagEntry.publisher.packageName !== workingEntry.publisher.packageName
  ) {
    throw new Error(
      `bumpRegistryAndDigestFiles: ${tag}:${rel} identity (${tagEntry.id}/${tagEntry.publisher.packageName}) mismatches working tree (${workingEntry.id}/${workingEntry.publisher.packageName})`
    );
  }
  return {
    id: tagEntry.id,
    packageName: tagEntry.publisher.packageName,
    packageVersion: currentVersion,
    digest: createHash("sha256").update(canonicalJsonValue(tagEntry), "utf8").digest("hex")
  };
}

function planRegistryAndDigestUpdates(newVersion, options = {}) {
  parseReleaseVersion(newVersion);
  const repoRoot = options.repoRoot ? resolve(options.repoRoot) : REPO_ROOT;
  const priorRecords = [];
  const records = [];
  const entryWrites = [];
  for (const rel of REGISTRY_ENTRY_FILES) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    const raw = readFileSync(abs, "utf8");
    const parsed = JSON.parse(raw);
    const entry = parsed?.entries?.[0];
    if (!entry?.publisher) continue;
    const currentVersion = entry.publisher.packageVersion;
    if (typeof currentVersion !== "string" || currentVersion.length === 0) {
      throw new Error(`bumpRegistryAndDigestFiles: missing publisher.packageVersion in ${rel}`);
    }
    if (currentVersion !== newVersion) {
      priorRecords.push(readPriorRecordFromTag(repoRoot, rel, entry));
    }
    entry.publisher.packageVersion = newVersion;
    const next = `${JSON.stringify(parsed, null, 2)}\n`;
    entryWrites.push({ rel, abs, raw, next });
    records.push({
      id: entry.id,
      packageName: entry.publisher.packageName,
      packageVersion: newVersion,
      digest: createHash("sha256").update(canonicalJsonValue(entry), "utf8").digest("hex")
    });
  }
  let bridgeLockWrite = null;
  const priorDigestsRel = existsSync(join(repoRoot, PRIOR_SHIPPED_ENTRY_DIGESTS_FILE))
    ? PRIOR_SHIPPED_ENTRY_DIGESTS_FILE
    : BRIDGE_LOCK_FILE;
  const bridgeLockAbs = join(repoRoot, priorDigestsRel);
  if (priorRecords.length > 0) {
    // D3: fail closed instead of silently skipping the table that bridge
    // locks auto-upgrade against (the thin branch shipped without it).
    if (!existsSync(bridgeLockAbs)) {
      throw new Error(
        `bumpRegistryAndDigestFiles: ${PRIOR_SHIPPED_ENTRY_DIGESTS_FILE} (or legacy ${BRIDGE_LOCK_FILE}) is missing; cannot record ${priorRecords.length} prior digest(s). Refusing to skip silently.`
      );
    }
    const raw = readFileSync(bridgeLockAbs, "utf8");
    const next = appendPriorShippedDigestsContent(raw, priorRecords);
    bridgeLockWrite = { rel: priorDigestsRel, abs: bridgeLockAbs, raw, next, priorCount: priorRecords.length };
  }
  let digestsWrite = null;
  const digestsAbs = join(repoRoot, SHIPPED_ENTRY_DIGESTS_FILE);
  if (records.length === 2 && !existsSync(digestsAbs)) {
    // D3: the publish path must never skip the generated digest table.
    throw new Error(
      `bumpRegistryAndDigestFiles: ${SHIPPED_ENTRY_DIGESTS_FILE} is missing; run node scripts/generate-registry-entries.mjs so the shipped-entry digest table exists before publishing. Refusing to skip silently.`
    );
  }
  if (records.length === 2 && existsSync(digestsAbs)) {
    const raw = readFileSync(digestsAbs, "utf8");
    const next =
      "// Generated by scripts/generate-registry-entries.mjs — do not edit by hand.\n" +
      "export interface ShippedEntryDigestRecord {\n" +
      "  readonly id: string;\n" +
      "  readonly packageName: string;\n" +
      "  readonly packageVersion: string;\n" +
      "  readonly digest: string;\n" +
      "}\n\n" +
      "export const CURRENT_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, ShippedEntryDigestRecord> = new Map([\n" +
      records
        .map(
          (rec) =>
            `  [${JSON.stringify(rec.id)}, { id: ${JSON.stringify(rec.id)}, packageName: ${JSON.stringify(rec.packageName)}, packageVersion: ${JSON.stringify(rec.packageVersion)}, digest: ${JSON.stringify(rec.digest)} }]`
        )
        .join(",\n") +
      "\n]);\n";
    digestsWrite = { rel: SHIPPED_ENTRY_DIGESTS_FILE, abs: digestsAbs, raw, next };
  }
  return { entryWrites, bridgeLockWrite, digestsWrite, priorRecords, records };
}

function applyRegistryAndDigestPlan(plan, newVersion, options = {}) {
  for (const item of plan.entryWrites) {
    if (item.raw === item.next) {
      process.stdout.write(`  ${item.rel}: already at ${newVersion}\n`);
    } else if (options.dryRun) {
      process.stdout.write(`  ${item.rel}: would bump to ${newVersion}\n`);
    } else {
      writeFileSync(item.abs, item.next, "utf8");
      process.stdout.write(`  ${item.rel}: bumped to ${newVersion}\n`);
    }
  }
  if (plan.bridgeLockWrite) {
    const { rel, abs, raw, next, priorCount } = plan.bridgeLockWrite;
    if (raw === next) {
      process.stdout.write(`  ${rel}: prior digests already recorded\n`);
    } else if (options.dryRun) {
      process.stdout.write(`  ${rel}: would add ${priorCount} prior digest(s)\n`);
    } else {
      writeFileSync(abs, next, "utf8");
      process.stdout.write(`  ${rel}: added ${priorCount} prior digest(s)\n`);
    }
  }
  if (plan.digestsWrite) {
    const { rel, abs, raw, next } = plan.digestsWrite;
    if (raw === next) {
      process.stdout.write(`  ${rel}: already at ${newVersion}\n`);
    } else if (options.dryRun) {
      process.stdout.write(`  ${rel}: would bump to ${newVersion}\n`);
    } else {
      writeFileSync(abs, next, "utf8");
      process.stdout.write(`  ${rel}: bumped to ${newVersion}\n`);
    }
  }
}

export function bumpRegistryAndDigestFiles(newVersion, options = {}) {
  const plan = planRegistryAndDigestUpdates(newVersion, options);
  applyRegistryAndDigestPlan(plan, newVersion, options);
  return { priorRecords: plan.priorRecords, records: plan.records };
}

function releasePackageFiles(repoRoot) {
  return [
    ...PACKAGE_FILES,
    ...[PRIVATE_CLI_MANIFEST, MCP_CENTRAL_DESCRIPTOR_FILE].filter(rel => existsSync(join(repoRoot, rel)))
  ];
}

function bumpAllPackages(newVersion, options = {}) {
  const repoRoot = options.repoRoot ? resolve(options.repoRoot) : REPO_ROOT;
  const registryPlan = planRegistryAndDigestUpdates(newVersion, { ...options, repoRoot });
  const fileWrites = [];
  for (const rel of releasePackageFiles(repoRoot)) {
    const absolute = join(repoRoot, rel);
    const raw = readFileSync(absolute, "utf8");
    const next =
      rel === "package-lock.json"
        ? bumpPackageLockContent(raw, newVersion)
        : rel === SMOKE_PIN_FILE
          ? bumpSmokeArtifactPinContent(raw, newVersion)
          : rel === MCP_CENTRAL_DESCRIPTOR_FILE
            ? bumpMcpCentralDescriptorContent(raw, newVersion)
            : bumpPackageJsonContent(raw, newVersion, { bumpVersion: rel !== PRIVATE_CLI_MANIFEST });
    fileWrites.push({ rel, absolute, raw, next });
  }
  for (const { rel, absolute, raw, next } of fileWrites) {
    if (raw === next) {
      process.stdout.write(`  ${rel}: already at ${newVersion}\n`);
      continue;
    }
    if (options.dryRun) {
      process.stdout.write(`  ${rel}: would bump to ${newVersion}\n`);
      continue;
    }
    writeFileSync(absolute, next, "utf8");
    process.stdout.write(`  ${rel}: bumped to ${newVersion}\n`);
  }
  applyRegistryAndDigestPlan(registryPlan, newVersion, options);
}

function assertCleanWorktree() {
  const result = spawnSync("git", ["status", "--porcelain"], {
    cwd: REPO_ROOT,
    encoding: "utf8"
  });
  if (result.status !== 0) {
    throw new Error(
      `git status --porcelain failed (exit code ${result.status ?? "signal:" + result.signal}).`
    );
  }
  if (!gitStatusIsClean(result.stdout ?? "")) {
    throw new Error(
      "release requires a clean worktree before verification. Commit, stash, or discard local changes first."
    );
  }
}

function currentBranchName() {
  const result = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8"
  });
  if (result.status !== 0) {
    throw new Error(
      `git rev-parse --abbrev-ref HEAD failed (exit code ${result.status ?? "signal:" + result.signal}).`
    );
  }
  return (result.stdout ?? "").trim();
}

function gitConfigBool(key) {
  const result = spawnSync("git", ["config", "--get", key], {
    cwd: REPO_ROOT,
    encoding: "utf8"
  });
  if (result.status !== 0) return false;
  return (result.stdout ?? "").trim().toLowerCase() === "true";
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`release: ${(err && err.message) || err}\n`);
    printHelp();
    process.exit(1);
  }

  if (args.help) {
    printHelp();
    return;
  }

  if (!args.version) {
    process.stderr.write("release: --version <X.Y.Z|X.Y.Z-rc.N> is required\n");
    printHelp();
    process.exit(1);
  }

  try {
    parseReleaseVersion(args.version);
  } catch (err) {
    process.stderr.write(`release: ${(err && err.message) || err}\n`);
    process.exit(1);
  }

  const newVersion = args.version;
  const tag = `v${newVersion}`;
  const dryRun = args.dryRun;

  process.stdout.write(
    `\n=== h2a release prep — target ${tag}${dryRun ? " (dry-run)" : ""} ===\n`
  );

  // Resolve the target branch up front so a detached HEAD fails before the
  // (long) verification run. In dry-run we still read the branch (read-only).
  const plan = planReleaseGitSteps({
    version: newVersion,
    currentBranch: currentBranchName()
  });

  runStep("Check clean worktree", "git", ["status", "--porcelain"], { dryRun });
  if (!dryRun) assertCleanWorktree();

  runStep("Typecheck", "npm", ["run", "typecheck"], { dryRun });
  runStep("Tests", "npm", ["test"], { dryRun });
  runStep("Check verification left worktree clean", "git", ["status", "--porcelain"], {
    dryRun
  });
  if (!dryRun) assertCleanWorktree();

  process.stdout.write("\n→ Bump package.json files\n");
  bumpAllPackages(newVersion, { dryRun });
  if (!dryRun) {
    checkPluginContentVersionBump(REPO_ROOT);
  }

  for (const step of plan.steps) {
    if (step.args[0] === "commit" && !dryRun && currentBranchName() === MAIN_BRANCH) {
      // Defence in depth: main is PR-only; never commit the bump on it.
      throw new Error("refusing to commit the release bump directly on main.");
    }
    runStep(step.label, step.command, step.args, { dryRun });
  }

  const signTag = dryRun ? false : gitConfigBool("commit.gpgsign");
  process.stdout.write(
    formatNextSteps({ version: newVersion, branch: plan.branch, signTag })
  );
}

// Run as CLI only when invoked directly (skip when imported by tests).
const invokedAsScript =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedAsScript) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`release: ${(err && err.message) || err}\n`);
    process.exit(1);
  });
}

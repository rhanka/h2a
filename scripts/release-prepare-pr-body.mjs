#!/usr/bin/env node
/**
 * Generate the PR body for `.github/workflows/release-prepare.yml`.
 *
 * Lists merged PRs on `main` since the latest reachable release/RC tag (`v[0-9]*`)
 * and verifies that both the PR title and body carry zero forbidden attribution
 * trailers before `gh pr create` runs.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { scanPrText } from "../packages/h2a/scripts/attribution-trailer-guard.mjs";

const RELEASE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;
const MERGE_PR_RE = /^Merge pull request #(\d+) from \S+(?:\s+(.*))?$/;
const SQUASH_PR_RE = /^(.+?)\s*\(#(\d+)\)\s*$/;

/**
 * Parse first-parent `git log --format=%H%x1f%s%x1f%b%x1e` output into
 * deduplicated merged PR records.
 *
 * @param {string} rawOutput
 * @returns {Array<{ number: number, title: string, sha: string }>}
 */
export function parseMergedPrEntries(rawOutput) {
  const entries = [];
  const seenNumbers = new Set();
  for (const record of String(rawOutput ?? "").split("\x1e")) {
    if (!record.trim()) continue;
    const parts = record.split("\x1f");
    const sha = (parts[0] ?? "").trim();
    const subject = (parts[1] ?? "").trim();
    const body = parts.slice(2).join("\x1f");

    const mergeMatch = MERGE_PR_RE.exec(subject);
    if (mergeMatch) {
      const number = Number(mergeMatch[1]);
      if (seenNumbers.has(number)) continue;
      seenNumbers.add(number);
      const firstBodyLine = body
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      const title = firstBodyLine || (mergeMatch[2] ?? "").trim() || subject;
      entries.push({ number, title, sha });
      continue;
    }

    const squashMatch = SQUASH_PR_RE.exec(subject);
    if (squashMatch) {
      const number = Number(squashMatch[2]);
      if (seenNumbers.has(number)) continue;
      seenNumbers.add(number);
      entries.push({ number, title: squashMatch[1].trim(), sha });
    }
  }
  return entries;
}

/**
 * Format the Markdown body for a `release/v<version>` pull request.
 *
 * @param {{ version: string, previousTag: string | null, baseSha: string, entries: Array<{ number: number, title: string, sha?: string }> }} input
 * @returns {string}
 */
export function formatReleasePrBody({ version, previousTag, baseSha, entries }) {
  if (!RELEASE_VERSION_RE.test(version)) {
    throw new Error(`Invalid release version "${version}"`);
  }
  const shortBase = String(baseSha ?? "").slice(0, 10) || "HEAD";
  const scopeLabel = previousTag
    ? `since \`${previousTag}\``
    : "on `main` (no prior `v*` tag found)";
  const lines = [
    `## Release preparation: \`v${version}\``,
    "",
    `- Base commit on \`main\`: \`${shortBase}\``,
    `- Preparation workflow: \`.github/workflows/release-prepare.yml\``,
    `- Tag / publish status: **not tagged, not published** (owner tags \`v${version}\` on the merged commit after CI passes and the PR merges)`,
    "",
    `### Merged PRs ${scopeLabel}`,
    "",
  ];
  if (!entries || entries.length === 0) {
    lines.push(`- _No merged pull requests found ${scopeLabel}._`);
  } else {
    for (const entry of entries) {
      lines.push(`- #${entry.number} — ${entry.title}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function runGit(repoRoot, args) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Build and trailer-validate the PR body directly from repository git history.
 *
 * @param {{ repoRoot?: string, version: string, baseSha?: string }} options
 * @returns {{ title: string, body: string, previousTag: string | null, entries: Array<{ number: number, title: string, sha: string }> }}
 */
export function buildReleasePrBodyFromRepo({
  repoRoot = process.cwd(),
  version,
  baseSha,
}) {
  if (!RELEASE_VERSION_RE.test(version)) {
    throw new Error(`Invalid release version "${version}"`);
  }
  const resolvedBase = baseSha ? baseSha.trim() : runGit(repoRoot, ["rev-parse", "HEAD"]);
  let previousTag = null;
  try {
    const tag = runGit(repoRoot, [
      "describe",
      "--tags",
      "--abbrev=0",
      "--match",
      "v[0-9]*",
      resolvedBase,
    ]);
    if (tag) previousTag = tag;
  } catch {
    previousTag = null;
  }
  const range = previousTag ? `${previousTag}..${resolvedBase}` : resolvedBase;
  const rawLog = runGit(repoRoot, [
    "log",
    "--first-parent",
    "--format=%H%x1f%s%x1f%b%x1e",
    range,
  ]);
  const entries = parseMergedPrEntries(rawLog);
  const title = `release: v${version}`;
  const body = formatReleasePrBody({
    version,
    previousTag,
    baseSha: resolvedBase,
    entries,
  });

  const titleCheck = scanPrText(title);
  if (!titleCheck.ok) {
    throw new Error(
      `Refusing PR title due to forbidden attribution pattern (${titleCheck.matches.map((m) => m.rule).join(", ")})`,
    );
  }
  const bodyCheck = scanPrText(body);
  if (!bodyCheck.ok) {
    throw new Error(
      `Refusing PR body due to forbidden attribution pattern (${bodyCheck.matches.map((m) => m.rule).join(", ")})`,
    );
  }

  return { title, body, previousTag, entries };
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--version") out.version = argv[++i];
    else if (argv[i] === "--base") out.baseSha = argv[++i];
    else if (argv[i] === "--out") out.outPath = argv[++i];
    else if (argv[i] === "--repo") out.repoRoot = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return out;
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  const { version, baseSha, outPath, repoRoot } = parseCliArgs(process.argv.slice(2));
  if (!version) {
    process.stderr.write("Usage: release-prepare-pr-body.mjs --version <X.Y.Z|X.Y.Z-rc.N> [--base <sha>] [--out <file>]\n");
    process.exit(2);
  }
  const result = buildReleasePrBodyFromRepo({ repoRoot, version, baseSha });
  if (outPath) {
    writeFileSync(outPath, result.body, "utf8");
  } else {
    process.stdout.write(result.body);
  }
}

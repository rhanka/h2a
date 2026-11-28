/**
 * Structural & unit validation for `.github/workflows/release-prepare.yml` and
 * `scripts/release-prepare-pr-body.mjs`.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

import { SHARD_COUNT } from "../../../scripts/ci-node-shards.mjs";
import { m17Context } from "../../../scripts/m17-ci-evidence.mjs";
import {
  buildReleasePrBodyFromRepo,
  formatReleasePrBody,
  parseMergedPrEntries,
} from "../../../scripts/release-prepare-pr-body.mjs";
import { scanPrText } from "../scripts/attribution-trailer-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const WORKFLOW_PATH = resolve(REPO_ROOT, ".github", "workflows", "release-prepare.yml");
const CI_WORKFLOW_PATH = resolve(REPO_ROOT, ".github", "workflows", "ci.yml");
const NO_COAUTHOR_PATH = resolve(REPO_ROOT, ".github", "workflows", "no-coauthor-trailer.yml");
const RELEASE_DOC_PATH = resolve(REPO_ROOT, "docs", "release.md");

const SOURCE = readFileSync(WORKFLOW_PATH, "utf8");
const WORKFLOW = YAML.parse(SOURCE);
const CI_WORKFLOW = YAML.parse(readFileSync(CI_WORKFLOW_PATH, "utf8"));

function job(id) {
  const entry = WORKFLOW.jobs?.[id];
  assert.ok(entry, `release-prepare.yml must define job "${id}"`);
  return entry;
}

test("release-prepare.yml triggers only on workflow_dispatch with a required version input and minimal permissions", () => {
  assert.deepEqual(Object.keys(WORKFLOW.on ?? {}), ["workflow_dispatch"]);
  const versionInput = WORKFLOW.on.workflow_dispatch?.inputs?.version;
  assert.ok(versionInput, "workflow_dispatch must declare version input");
  assert.equal(versionInput.required, true);
  assert.equal(versionInput.type, "string");

  assert.deepEqual(WORKFLOW.permissions, {
    contents: "write",
    "pull-requests": "write",
  });
  assert.deepEqual(job("resolve-release-sha").permissions, { contents: "read" });
  assert.deepEqual(job("node-qualification").permissions, { contents: "read" });
  assert.deepEqual(job("prepare").permissions, {
    contents: "write",
    "pull-requests": "write",
  });
});

test("release-prepare.yml resolves main once, runs node-qualification with ci.yml Node pins, and fails closed", () => {
  const pin22 = CI_WORKFLOW.env?.PIN_NODE_22;
  const pin24 = CI_WORKFLOW.env?.PIN_NODE_24;
  assert.match(String(pin22 ?? ""), /^22\.\d+\.\d+$/);
  assert.match(String(pin24 ?? ""), /^24\.\d+\.\d+$/);
  assert.equal(WORKFLOW.env?.PIN_NODE_22, pin22);
  assert.equal(WORKFLOW.env?.PIN_NODE_24, pin24);

  const resolveJob = job("resolve-release-sha");
  assert.equal(resolveJob["runs-on"], "ubuntu-24.04");
  assert.equal(resolveJob.outputs?.["release-sha"], "${{ steps.resolve.outputs.sha }}");
  const resolveRun = String(resolveJob.steps.find((s) => s.id === "resolve")?.run ?? "");
  assert.match(resolveRun, /git ls-remote "\$remote" "refs\/heads\/main"/);
  assert.match(resolveRun, /refs\/heads\/release\/v\$\{TARGET_VERSION\}/);
  assert.match(resolveRun, /refs\/tags\/v\$\{TARGET_VERSION\}/);

  const qualJob = job("node-qualification");
  assert.equal(qualJob.needs, "resolve-release-sha");
  assert.equal(qualJob.if, undefined);
  assert.equal(qualJob.uses, "./.github/workflows/node-qualification.yml");
  assert.deepEqual(qualJob.with, {
    "release-sha": "${{ needs.resolve-release-sha.outputs.release-sha }}",
    "pin-node-22": pin22,
    "pin-node-24": pin24,
  });
});

test("prepare job checks out main with full history/tags, uses pinned Node, runs npm run release, pushes branch, and opens PR without tagging or publishing", () => {
  const prepare = job("prepare");
  assert.deepEqual(prepare.needs, ["resolve-release-sha", "node-qualification"]);
  assert.equal(prepare.if, undefined);
  assert.equal(prepare["runs-on"], "ubuntu-24.04");

  const checkout = prepare.steps.find((s) => s.uses === "actions/checkout@v4");
  assert.ok(checkout, "prepare must check out the repository");
  assert.equal(checkout.with?.ref, "main");
  assert.equal(checkout.with?.["fetch-depth"], 0);
  assert.equal(checkout.with?.["fetch-tags"], true);

  const setups = prepare.steps.filter((s) => String(s.uses ?? "").startsWith("actions/setup-node"));
  assert.equal(setups.length, 1);
  assert.equal(setups[0].with?.["node-version"], "${{ env.PIN_NODE_22 }}");
  assert.equal(setups[0].with?.cache, "npm");

  const prepareCiIdx = prepare.steps.findIndex((s) => s.run === "node scripts/test-sandbox.mjs --prepare-ci");
  const npmCiIdx = prepare.steps.findIndex((s) => s.run === "npm ci");
  const oracleIdx = prepare.steps.findIndex((s) => String(s.run ?? "").includes("@openai/codex@"));
  const releaseIdx = prepare.steps.findIndex((s) => String(s.run ?? "").includes('npm run release -- --version "$TARGET_VERSION"'));
  const guardIdx = prepare.steps.findIndex((s) => String(s.run ?? "").includes("attribution-trailer-guard.mjs"));
  const pushPrIdx = prepare.steps.findIndex((s) => String(s.run ?? "").includes("gh pr create"));

  assert.ok(prepareCiIdx >= 0 && npmCiIdx > prepareCiIdx);
  assert.ok(oracleIdx > npmCiIdx);
  assert.ok(releaseIdx > oracleIdx);
  assert.ok(guardIdx > releaseIdx);
  assert.ok(pushPrIdx > guardIdx);

  // Required same-run companion proofs from node-qualification are downloaded before npm run release.
  const downloads = prepare.steps
    .filter((s) => s.uses === "actions/download-artifact@v4")
    .map((s) => s.with?.name);
  assert.deepEqual(downloads, [
    "m17-${{ github.run_id }}-node22",
    "bulk-${{ github.run_id }}-node22",
    ...Array.from({ length: SHARD_COUNT }, (_, i) => `node-shard-\${{ github.run_id }}-node22-shard${i}`),
  ]);
  for (const step of prepare.steps.filter((s) => s.uses === "actions/download-artifact@v4")) {
    assert.ok(prepare.steps.indexOf(step) < releaseIdx, "all companion proofs must download before npm run release");
  }

  const releaseStep = prepare.steps[releaseIdx];
  assert.deepEqual(releaseStep.env, {
    TARGET_VERSION: "${{ inputs.version }}",
    H2A_TEST_CI_M17_REPORT: "${{ github.workspace }}/tmp/m17-import/proof.json",
    H2A_TEST_CI_BULK_REPORT: "${{ github.workspace }}/tmp/bulk-import/proof.json",
    H2A_TEST_NODE_SHARD_DIR: "${{ github.workspace }}/tmp/node-shards",
    H2A_TEST_EXPECTED_SHA: "${{ needs.resolve-release-sha.outputs.release-sha }}",
  });
  assert.match(releaseStep.run, /git config user\.name "Fabien Antoine"/);
  assert.match(releaseStep.run, /git config user\.email "fabien\.antoine@m4x\.org"/);

  const guardStep = prepare.steps[guardIdx];
  assert.match(guardStep.run, /--require-name "Fabien Antoine"/);
  assert.match(guardStep.run, /git tag --list/);

  const pushPrStep = prepare.steps[pushPrIdx];
  assert.equal(pushPrStep.env?.GH_TOKEN, "${{ github.token }}");
  assert.match(pushPrStep.run, /scripts\/release-prepare-pr-body\.mjs/);
  assert.match(pushPrStep.run, /git push -u origin "\$branch"/);
  assert.match(pushPrStep.run, /gh pr create[\s\S]*--base main[\s\S]*--head "\$branch"/);

  const cleanup = prepare.steps.find((s) => s.name === "Clean the disposable TMPDIR");
  assert.equal(cleanup?.if, "always()");

  for (const [jobId, job_] of Object.entries(WORKFLOW.jobs)) {
    for (const step of job_.steps ?? []) {
      assert.equal(step["continue-on-error"], undefined, `${jobId} must never swallow errors`);
    }
  }

  // Confinement & safety invariants: never tag, publish, use /tmp, or invoke python.
  assert.doesNotMatch(SOURCE, /\bnpm\s+publish\b/);
  assert.doesNotMatch(SOURCE, /\bgh\s+release\s+create\b/);
  assert.doesNotMatch(SOURCE, /\bgit\s+tag\s+(?:-[as]|v)/);
  assert.doesNotMatch(SOURCE, /(?:^|[\s"'=:])\/tmp(?:\/|$)/m);
  assert.doesNotMatch(SOURCE, /\bpython\d*\b/i);
});

test("m17Context admits release-prepare workflow alongside ci and release", () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const context = m17Context(REPO_ROOT, {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "rhanka/h2a",
    GITHUB_WORKFLOW: "release-prepare",
    GITHUB_RUN_ID: "424242",
    GITHUB_RUN_ATTEMPT: "1",
    H2A_TEST_EXPECTED_SHA: head,
  });
  assert.equal(context.workflow, "release-prepare");
  assert.equal(context.sha, head);
});

test("no-coauthor-trailer.yml keeps owner-only commits and scopes github-actions[bot] PR-author exception strictly to same-repo release/v* PRs", () => {
  const guardWorkflow = readFileSync(NO_COAUTHOR_PATH, "utf8");
  assert.match(guardWorkflow, /isReleasePrepPr/);
  assert.match(guardWorkflow, /repoFullName === 'rhanka\/h2a'/);
  assert.match(guardWorkflow, /prHeadRepo === 'rhanka\/h2a'/);
  assert.match(guardWorkflow, /allowReleasePrepBotPr = isReleasePrepPr && lowerPrAuthor === 'github-actions\[bot\]'/);
});

test("docs/release.md establishes gh workflow run release-prepare.yml as standard path while keeping local fallback", () => {
  const doc = readFileSync(RELEASE_DOC_PATH, "utf8");
  assert.match(doc, /gh workflow run release-prepare\.yml -f version=/);
  assert.match(doc, /npm run release -- --version /);
  assert.match(doc, /contents: write.*pull-requests: write/);
});

test("release-prepare-pr-body parses merge and squash PRs and produces trailer-free Markdown", (t) => {
  const sampleRaw = [
    "aaaa\x1fMerge pull request #568 from rhanka/fix/release-rc-train\x1ffix(release): support RC train\n\n\x1e",
    "bbbb\x1ffeat(core): add durable guard (#567)\x1f\x1e",
    "cccc\x1fMerge pull request #568 from rhanka/fix/release-rc-train\x1fduplicate\x1e",
    "dddd\x1fchore: direct commit without PR\x1f\x1e",
  ].join("");
  const entries = parseMergedPrEntries(sampleRaw);
  assert.deepEqual(entries, [
    { number: 568, title: "fix(release): support RC train", sha: "aaaa" },
    { number: 567, title: "feat(core): add durable guard", sha: "bbbb" },
  ]);

  const body = formatReleasePrBody({
    version: "0.98.12-rc.1",
    previousTag: "v0.98.11",
    baseSha: "e05e00e6e4dedd6794956bf972535b2ade436487",
    entries,
  });
  assert.match(body, /v0\.98\.12-rc\.1/);
  assert.match(body, /Merged PRs since `v0\.98\.11`/);
  assert.match(body, /- #568 — fix\(release\): support RC train/);
  assert.match(body, /- #567 — feat\(core\): add durable guard/);
  assert.equal(scanPrText(body).ok, true);

  const lab = mkdtempSync(join(tmpdir(), "release-prep-pr-body-"));
  t.after(() => rmSync(lab, { recursive: true, force: true }));
  const runGit = (...args) =>
    execFileSync("git", ["-C", lab, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_AUTHOR_NAME: "Fabien Antoine",
        GIT_AUTHOR_EMAIL: "fabien.antoine@m4x.org",
        GIT_COMMITTER_NAME: "Fabien Antoine",
        GIT_COMMITTER_EMAIL: "fabien.antoine@m4x.org",
      },
    }).trim();
  runGit("init", "-q", "-b", "main");
  runGit("config", "commit.gpgsign", "false");
  writeFileSync(join(lab, "README.md"), "1\n");
  runGit("add", "README.md");
  runGit("commit", "-q", "--no-verify", "-m", "release: v0.98.11");
  runGit("tag", "-a", "v0.98.11", "-m", "v0.98.11");
  writeFileSync(join(lab, "README.md"), "2\n");
  runGit("add", "README.md");
  runGit("commit", "-q", "--no-verify", "-m", "Merge pull request #568 from rhanka/fix/release-rc-train\n\nfix(release): support RC train");
  const headSha = runGit("rev-parse", "HEAD");
  const generated = buildReleasePrBodyFromRepo({
    repoRoot: lab,
    version: "0.98.12-rc.1",
    baseSha: headSha,
  });
  assert.equal(generated.previousTag, "v0.98.11");
  assert.equal(generated.entries.length, 1);
  assert.equal(generated.entries[0].number, 568);
  assert.equal(scanPrText(generated.title).ok, true);
  assert.equal(scanPrText(generated.body).ok, true);

  const outFile = join(lab, "pr-body.md");
  const cli = spawnSync(
    process.execPath,
    [
      resolve(REPO_ROOT, "scripts/release-prepare-pr-body.mjs"),
      "--version",
      "0.98.12-rc.1",
      "--base",
      headSha,
      "--repo",
      lab,
      "--out",
      outFile,
    ],
    { encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(readFileSync(outFile, "utf8"), /#568 — fix\(release\): support RC train/);
});

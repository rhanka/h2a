/**
 * Release-side Node qualification wiring (v0.98.9-rc.3 verify incident).
 *
 * The v0.98.9-rc.3 verify run (42431777636) proved the single-job release
 * `npm test` cannot re-execute the post-#354 suite: the M17 campaign
 * (mh-l5-concurrency) grazes its own 1350s producer backstop while the
 * aggregate `tests` budget is 21 minutes, and it started ~12 minutes into
 * that budget on both legs. ci.yml's answer (edd77a39c) was to run M17, the
 * bulk lane and duration-balanced node shards as PRODUCERS and import their
 * same-run sealed proofs behind the aggregate npm test. A release that does
 * not import those proofs gates a suite subset that already proved
 * unfinishable — so release.yml must invoke the same producer graph at the
 * gated release SHA and verify must consume the exact same-run evidence.
 *
 * This is a parse+assert test: it pins the reusable node-qualification.yml
 * graph, the release.yml job that calls it, and the verify imports.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

import { m17Context, verifyProofContext } from "../../../scripts/m17-ci-evidence.mjs";
import { bulkContext } from "../../../scripts/bulk-ci-evidence.mjs";
import { SHARD_COUNT } from "../../../scripts/ci-node-shards.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const readWorkflow = (name) =>
  YAML.parse(readFileSync(resolve(REPO_ROOT, ".github", "workflows", name), "utf8"));

test("release.yml calls the Node qualification graph at the resolved release SHA before verify", () => {
  const release = readWorkflow("release.yml");
  const entry = release.jobs["node-qualification"];
  assert.ok(entry, "release.yml must carry a node-qualification job");
  assert.equal(entry.uses, "./.github/workflows/node-qualification.yml");
  assert.equal(entry.needs, "resolve-release-sha");
  assert.equal(entry.if, undefined, "a skipped qualification must never have satisfied verify");
  assert.equal(entry.with["release-sha"], "${{ needs.resolve-release-sha.outputs.release-sha }}",
    "the producers must gate the ONE resolved SHA, never a mutable tag or GITHUB_SHA");
  assert.deepEqual(release.jobs.verify.needs, ["resolve-release-sha", "native-recovery", "node-qualification"],
    "verify must consume the qualification verdict: a failed or cancelled producer blocks the release");
  assert.equal(entry.steps, undefined, "the release entry must delegate, never inline producer steps");
});

test("verify imports the same-run M17, bulk and shard evidence behind npm test", () => {
  const release = readWorkflow("release.yml");
  const verify = release.jobs.verify;
  const steps = verify.steps;
  const trust = steps.findIndex((step) => step.run === "node scripts/test-sandbox.mjs -- node --import ./packages/h2a/test/helpers/native-isolation.js --test packages/h2a/test/run-test-gates.test.js");
  const npmTest = steps.findIndex((step) => step.run === "npm test");
  assert.ok(trust !== -1 && npmTest !== -1 && trust < npmTest);
  const downloads = steps.filter((step) => String(step.uses ?? "") === "actions/download-artifact@v4");
  const runId = "${{ github.run_id }}";
  const node = "${{ matrix.node }}";
  const wanted = [
    `m17-${runId}-node${node}`,
    `bulk-${runId}-node${node}`,
    ...Array.from({ length: SHARD_COUNT }, (_, index) => `node-shard-${runId}-node${node}-shard${index}`),
  ];
  assert.deepEqual(downloads.map((step) => step.with.name), wanted,
    "verify must download this leg's M17 and bulk proofs plus every shard envelope — a missing artifact fails the download, and a renamed one never reaches npm test");
  for (const step of downloads) {
    assert.equal(step.if, undefined, "a conditional import can silently skip evidence");
  }
  for (const step of downloads) assert.ok(steps.indexOf(step) > trust && steps.indexOf(step) < npmTest,
    "the evidence must be in place before npm test runs");
  const paths = new Map(downloads.map((step) => {
    const artifact = step.with.name.startsWith("m17-") ? "m17" : step.with.name.startsWith("bulk-") ? "bulk" : "node-shards";
    return [artifact, step.with.path];
  }));
  assert.deepEqual(paths, new Map([["m17", "tmp/m17-import"], ["bulk", "tmp/bulk-import"], ["node-shards", "tmp/node-shards"]]));
  assert.deepEqual(verify.steps.find((step) => step.run === "npm test").env, {
    H2A_TEST_CI_M17_REPORT: "${{ github.workspace }}/tmp/m17-import/proof.json",
    H2A_TEST_CI_BULK_REPORT: "${{ github.workspace }}/tmp/bulk-import/proof.json",
    H2A_TEST_NODE_SHARD_DIR: "${{ github.workspace }}/tmp/node-shards",
    H2A_TEST_EXPECTED_SHA: "${{ needs.resolve-release-sha.outputs.release-sha }}",
  }, "npm test must consume the imported proofs and pin the gated SHA (GITHUB_SHA is the default-branch head on a backfill dispatch)");
});

test("the qualification mutation holes stay red: dropped producers, renamed evidence, unpinned SHA", () => {
  const release = readFileSync(resolve(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  for (const [before, after] of [
    ["needs: [resolve-release-sha, native-recovery, node-qualification]",
      "needs: [resolve-release-sha, native-recovery]"],
    ["name: m17-${{ github.run_id }}-node${{ matrix.node }}\n          path: tmp/m17-import",
      "name: m17-last-success\n          path: tmp/m17-import"],
    ["name: node-shard-${{ github.run_id }}-node${{ matrix.node }}-shard3", "name: node-shard-${{ github.run_id }}-node${{ matrix.node }}-shard0"],
    ["H2A_TEST_NODE_SHARD_DIR: ${{ github.workspace }}/tmp/node-shards", "H2A_OPTIONAL_SHARD_DIR: ${{ github.workspace }}/tmp/node-shards"],
    ["H2A_TEST_EXPECTED_SHA: ${{ needs.resolve-release-sha.outputs.release-sha }}", "H2A_TEST_EXPECTED_SHA: ${{ github.sha }}"],
  ]) {
    assert.ok(release.includes(before), `mutation baseline missing: ${before}`);
    assert.throws(() => assertWiring(release.replaceAll(before, after)), before);
  }
});

function assertWiring(source) {
  const release = YAML.parse(source);
  const entry = release.jobs["node-qualification"];
  assert.ok(entry && entry.uses === "./.github/workflows/node-qualification.yml");
  assert.deepEqual(release.jobs.verify.needs, ["resolve-release-sha", "native-recovery", "node-qualification"]);
  const runId = "${{ github.run_id }}";
  const node = "${{ matrix.node }}";
  const names = release.jobs.verify.steps
    .filter((step) => step.uses === "actions/download-artifact@v4")
    .map((step) => step.with.name);
  assert.deepEqual(names, [
    `m17-${runId}-node${node}`,
    `bulk-${runId}-node${node}`,
    ...Array.from({ length: SHARD_COUNT }, (_, index) => `node-shard-${runId}-node${node}-shard${index}`),
  ]);
  const npmTest = release.jobs.verify.steps.find((step) => step.run === "npm test");
  assert.deepEqual(npmTest.env, {
    H2A_TEST_CI_M17_REPORT: "${{ github.workspace }}/tmp/m17-import/proof.json",
    H2A_TEST_CI_BULK_REPORT: "${{ github.workspace }}/tmp/bulk-import/proof.json",
    H2A_TEST_NODE_SHARD_DIR: "${{ github.workspace }}/tmp/node-shards",
    H2A_TEST_EXPECTED_SHA: "${{ needs.resolve-release-sha.outputs.release-sha }}",
  });
}

test("node-qualification.yml reuses the ci producer graph at the gated release SHA", () => {
  const wf = readWorkflow("node-qualification.yml");
  assert.equal(wf.on.workflow_call.inputs["release-sha"].required, true,
    "the reusable workflow must REQUIRE the resolved release SHA");
  assert.equal(wf.on.workflow_dispatch, undefined, "dispatching the producers without a gated SHA gates nothing");
  const sha = "${{ inputs.release-sha }}";
  for (const [id, timeout, extra] of [
    ["m17-qualification", 25, "m17"],
    ["bulk-part", 35, "bulk"], // 0.98.11 lane: throttled first fixture population
    ["node-shard", 20, "shard"],
  ]) {
    const job = wf.jobs[id];
    assert.ok(job, `node-qualification.yml must carry the ${id} producer`);
    assert.equal(job["runs-on"], "ubuntu-24.04");
    assert.equal(job["timeout-minutes"], timeout);
    assert.deepEqual(job.strategy.matrix.node, ["22", "24"]);
    assert.equal(job.env.H2A_TEST_EXPECTED_SHA, sha,
      `${id} must bind every sealed proof to the gated release SHA`);
    const checkout = job.steps.find((step) => step.uses === "actions/checkout@v4");
    assert.equal(checkout.with.ref, sha, `${id} must check out the gated release SHA`);
    assert.equal(checkout.with["fetch-depth"], 0, `${id} needs the full tree the ci producers use`);
    const setups = job.steps.filter((step) => String(step.uses ?? "").startsWith("actions/setup-node"));
    assert.equal(setups.length, 1, `${id} must carry exactly one setup-node`);
    assert.equal(setups[0].with["node-version"], "${{ matrix.node == '24' && inputs.pin-node-24 || inputs.pin-node-22 }}",
      `${id} must pin exact Node versions from inputs matching verify and ci.yml; floating matrix.node drifts across runner images`);
  }
  const m17 = wf.jobs["m17-qualification"];
  assert.equal(m17.needs, undefined, "the M17 producer has no upstream dependency beyond the SHA");
  assert.ok(m17.steps.some((step) => step.run === "node scripts/test-sandbox.mjs --prepare-ci"));
  assert.ok(m17.steps.some((step) => step.run === "node scripts/test-sandbox.mjs -- node scripts/ci-m17-proof.mjs run"));
  assert.ok(m17.steps.some((step) => step.run === "node scripts/ci-m17-proof.mjs finalize"));
  assert.equal(m17.steps.find((step) => step.name === "Remove the private M17 data volume").if,
    "${{ always() && env.H2A_TEST_M17_TMPDIR != '' }}",
    "the M17 volume cleanup must stay unconditional-always; a success()-gated cleanup leaks the volume on red runs");
  const bulk = wf.jobs["bulk-part"];
  assert.equal(bulk.needs, undefined);
  assert.ok(bulk.steps.some((step) => step.run === "node scripts/test-sandbox.mjs --prepare-ci"));
  assert.deepEqual(bulk.strategy.matrix.part, ["1", "2"]);
  assert.ok(bulk.steps.some((step) => step.run === "node scripts/test-sandbox.mjs -- node scripts/ci-bulk-proof.mjs --part=${{ matrix.part }}"));
  assert.equal(bulk.steps.find((step) => String(step.run ?? "").includes("node scripts/ci-bulk-proof.mjs")).env.H2A_TEST_CI_BULK_OUTPUT,
    "${{ github.workspace }}/tmp/bulk-export");
  const merge = wf.jobs["bulk-qualification"];
  assert.equal(merge.needs, "bulk-part");
  assert.equal(merge.if, "${{ always() }}");
  assert.deepEqual(merge.strategy.matrix.node, ["22", "24"]);
  assert.equal(merge.env.H2A_TEST_EXPECTED_SHA, sha, "the assembly must bind the gated release SHA");
  assert.equal(merge.steps.find((step) => step.uses === "actions/checkout@v4").with.ref, sha);
  assert.equal(merge.steps.find((step) => String(step.uses ?? "").startsWith("actions/setup-node")).with["node-version"],
    "${{ matrix.node == '24' && inputs.pin-node-24 || inputs.pin-node-22 }}");
  assert.ok(merge.steps.some((step) => step.name === "Seal the bulk proof from both halves"));
  const shard = wf.jobs["node-shard"];
  assert.deepEqual(shard.needs, ["m17-qualification", "bulk-qualification"]);
  assert.equal(shard.if, "${{ always() }}",
    "the shard legs must run and FAIL when a producer fails, never skip green");
  assert.deepEqual(shard.strategy.matrix.shard, [0, 1, 2, 3]);
  assert.equal(shard.steps.find((step) => step.name === "Require both complete M17 qualifications").run,
    'test "$M17_RESULT" = success');
  assert.equal(shard.steps.find((step) => step.name === "Require both complete bulk qualifications").run,
    'test "$BULK_RESULT" = success');
  assert.ok(shard.steps.some((step) => String(step.run).includes("scripts/run-node-shard.mjs")),
    "the shards execute the dedicated shard runner, never the full gate entrypoint");
  assert.ok(!shard.steps.some((step) => String(step.run ?? "").includes("run-test-gates.mjs")),
    "a shard running the full gate would duplicate every suite");
  const runId = "${{ github.run_id }}";
  const node = "${{ matrix.node }}";
  for (const prefix of ["m17", "bulk"]) {
    assert.ok(shard.steps.some((step) => step.uses === "actions/download-artifact@v4" &&
      step.with.name === `${prefix}-${runId}-node${node}`),
      `each shard leg must reverify the ${prefix} producer succeeded on its own node leg`);
  }
  const uploads = new Map([
    ["m17-qualification", `m17-${runId}-node${node}`],
    ["bulk-qualification", `bulk-${runId}-node${node}`],
    ["node-shard", `node-shard-${runId}-node${node}-shard${"${{ matrix.shard }}"}`],
  ]);
  for (const [id, name] of uploads) {
    const upload = wf.jobs[id].steps.find((step) => step.uses === "actions/upload-artifact@v4");
    assert.ok(upload, `${id} must upload its sealed evidence`);
    assert.equal(upload.with.name, name, "artifact names must match what verify downloads, this run and leg");
    assert.equal(upload.with["if-no-files-found"], "error", "a missing proof must fail the producer, not the consumer");
  }
});

test("the reusable producer mutations stay red: unpinned SHA, skipped legs, renamed artifacts", () => {
  const source = readFileSync(resolve(REPO_ROOT, ".github", "workflows", "node-qualification.yml"), "utf8");
  for (const [before, after] of [
    ["H2A_TEST_EXPECTED_SHA: ${{ inputs.release-sha }}", "H2A_TEST_EXPECTED_SHA: ${{ github.sha }}"],
    ["ref: ${{ inputs.release-sha }}", "ref: main"],
    ["shard: [0, 1, 2, 3]", "shard: [0, 1, 2]"],
    ["run: node scripts/test-sandbox.mjs -- node scripts/run-node-shard.mjs --shard=${{ matrix.shard }}", "run: node scripts/run-test-gates.mjs"],
    ['run: test "$M17_RESULT" = success', "run: true"],
    ['run: test "$BULK_RESULT" = success', "run: true"],
    ["name: node-shard-${{ github.run_id }}-node${{ matrix.node }}-shard${{ matrix.shard }}", "name: node-shard-shared"],
    ["if-no-files-found: error", "if-no-files-found: warn"],
  ]) {
    assert.ok(source.includes(before), `mutation baseline missing: ${before}`);
    assert.throws(() => assertProducerGraph(source.replaceAll(before, after)), before);
  }
});

function assertProducerGraph(source) {
  const wf = YAML.parse(source);
  const producers = ["m17-qualification", "bulk-qualification", "node-shard"];
  for (const id of producers) {
    const job = wf.jobs[id];
    assert.ok(job, `missing producer: ${id}`);
    assert.equal(job.env.H2A_TEST_EXPECTED_SHA, "${{ inputs.release-sha }}");
    assert.equal(job.steps.find((step) => step.uses === "actions/checkout@v4").with.ref, "${{ inputs.release-sha }}");
    const upload = job.steps.find((step) => step.uses === "actions/upload-artifact@v4");
    assert.equal(upload.with["if-no-files-found"], "error");
  }
  const shard = wf.jobs["node-shard"];
  assert.deepEqual(shard.strategy.matrix.shard, [0, 1, 2, 3]);
  assert.ok(shard.steps.some((step) => String(step.run ?? "").includes("scripts/run-node-shard.mjs")));
  assert.ok(!shard.steps.some((step) => String(step.run ?? "").includes("run-test-gates.mjs")));
  assert.equal(shard.steps.find((step) => step.name === "Require both complete M17 qualifications").run, 'test "$M17_RESULT" = success');
  assert.equal(shard.steps.find((step) => step.name === "Require both complete bulk qualifications").run, 'test "$BULK_RESULT" = success');
  const runId = "${{ github.run_id }}";
  const node = "${{ matrix.node }}";
  assert.equal(wf.jobs["m17-qualification"].steps.find((step) => step.uses === "actions/upload-artifact@v4").with.name,
    `m17-${runId}-node${node}`);
  assert.equal(wf.jobs["bulk-qualification"].steps.find((step) => step.uses === "actions/upload-artifact@v4").with.name,
    `bulk-${runId}-node${node}`);
  assert.equal(shard.steps.find((step) => step.uses === "actions/upload-artifact@v4").with.name,
    `node-shard-${runId}-node${node}-shard${"${{ matrix.shard }}"}`);
}

test("m17Context accepts the release workflow behind the pinned SHA and rejects drift or foreign workflows", () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const base = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "rhanka/h2a",
    GITHUB_RUN_ID: "424242", GITHUB_RUN_ATTEMPT: "1" };
  // Backfill dispatch shape: GITHUB_SHA is the default-branch head and does
  // NOT match the gated checkout, so the release must pass the resolved SHA.
  const context = m17Context(REPO_ROOT, { ...base, GITHUB_WORKFLOW: "release",
    GITHUB_SHA: "f".repeat(40), H2A_TEST_EXPECTED_SHA: head });
  assert.equal(context.workflow, "release");
  assert.equal(context.sha, head, "the sealed context must bind HEAD — the gated tree that runs the tests");
  assert.throws(() => m17Context(REPO_ROOT, { ...base, GITHUB_WORKFLOW: "release", GITHUB_SHA: "f".repeat(40) }),
    "without the override a backfill dispatch binds the wrong SHA and must fail closed");
  assert.throws(() => m17Context(REPO_ROOT, { ...base, GITHUB_WORKFLOW: "smoke", H2A_TEST_EXPECTED_SHA: head }),
    "a workflow outside {ci, release} is a foreign proof context");
  assert.throws(() => m17Context(REPO_ROOT, { ...base, GITHUB_WORKFLOW: "release",
    GITHUB_SHA: head, H2A_TEST_EXPECTED_SHA: "f".repeat(40) }),
    "an override that disagrees with the checkout must fail closed");
  // ci keeps its default contract: PR merge checkout, no override needed.
  assert.equal(m17Context(REPO_ROOT, { ...base, GITHUB_WORKFLOW: "ci", GITHUB_SHA: head }).sha, head);
});

function assertReleaseNodePins(ciWorkflow, releaseWorkflow, qualificationWorkflow) {
  const pin22 = ciWorkflow.env?.PIN_NODE_22;
  const pin24 = ciWorkflow.env?.PIN_NODE_24;
  assert.match(String(pin22 ?? ""), /^22\.\d+\.\d+$/, "ci.yml must pin an exact Node 22.x.y version");
  assert.match(String(pin24 ?? ""), /^24\.\d+\.\d+$/, "ci.yml must pin an exact Node 24.x.y version");

  const qualCall = releaseWorkflow.jobs["node-qualification"];
  assert.equal(qualCall?.with?.["pin-node-22"], pin22,
    "release.yml must pass ci.yml's exact PIN_NODE_22 to node-qualification.yml");
  assert.equal(qualCall?.with?.["pin-node-24"], pin24,
    "release.yml must pass ci.yml's exact PIN_NODE_24 to node-qualification.yml");

  for (const inputName of ["pin-node-22", "pin-node-24"]) {
    const input = qualificationWorkflow.on?.workflow_call?.inputs?.[inputName];
    assert.equal(input?.required, true, `node-qualification.yml must require ${inputName}`);
    assert.equal(input?.type, "string", `node-qualification.yml ${inputName} must be a string input`);
  }

  const expectedQualNode = "${{ matrix.node == '24' && inputs.pin-node-24 || inputs.pin-node-22 }}";
  for (const id of ["m17-qualification", "bulk-qualification", "node-shard"]) {
    const setups = (qualificationWorkflow.jobs[id]?.steps ?? [])
      .filter((step) => String(step.uses ?? "").startsWith("actions/setup-node"));
    assert.equal(setups.length, 1, `${id} must carry exactly one setup-node`);
    assert.equal(setups[0].with?.["node-version"], expectedQualNode,
      `${id} must pin exact Node versions from inputs instead of floating matrix.node (run 44602999872 drift)`);
  }

  const expectedVerifyNode = `\${{ matrix.node == '24' && '${pin24}' || '${pin22}' }}`;
  const verifySetups = (releaseWorkflow.jobs.verify?.steps ?? [])
    .filter((step) => String(step.uses ?? "").startsWith("actions/setup-node"));
  assert.equal(verifySetups.length, 1, "verify must carry exactly one setup-node");
  assert.equal(verifySetups[0].with?.["node-version"], expectedVerifyNode,
    "verify must resolve the exact same pinned Node 22/24 versions as node-qualification and ci.yml");
}

test("release.yml and node-qualification.yml pin the exact ci.yml Node versions on every proof-bound leg", () => {
  const ci = readWorkflow("ci.yml");
  const release = readWorkflow("release.yml");
  const qualification = readWorkflow("node-qualification.yml");
  assertReleaseNodePins(ci, release, qualification);

  // Negative controls: floating matrix.node, single-leg fixed version, or
  // producer/consumer pin drift must fail closed.
  const floatingQual = structuredClone(qualification);
  floatingQual.jobs["node-shard"].steps.find((s) => String(s.uses ?? "").startsWith("actions/setup-node")).with["node-version"] = "${{ matrix.node }}";
  assert.throws(() => assertReleaseNodePins(ci, release, floatingQual), /floating matrix\.node/);

  const floatingVerify = structuredClone(release);
  floatingVerify.jobs.verify.steps.find((s) => String(s.uses ?? "").startsWith("actions/setup-node")).with["node-version"] = "${{ matrix.node }}";
  assert.throws(() => assertReleaseNodePins(ci, floatingVerify, qualification), /pinned Node 22\/24/);

  const singleLegVerify = structuredClone(release);
  singleLegVerify.jobs.verify.steps.find((s) => String(s.uses ?? "").startsWith("actions/setup-node")).with["node-version"] = ci.env.PIN_NODE_22;
  assert.throws(() => assertReleaseNodePins(ci, singleLegVerify, qualification), /pinned Node 22\/24/);

  const driftedRelease = structuredClone(release);
  driftedRelease.jobs["node-qualification"].with["pin-node-22"] = "22.23.5";
  assert.throws(() => assertReleaseNodePins(ci, driftedRelease, qualification), /PIN_NODE_22/);
});

test("release proof provenance rejects patch-level Node drift between producer and shard (v0.98.11-rc.2)", () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const env = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "rhanka/h2a",
    GITHUB_WORKFLOW: "release",
    GITHUB_RUN_ID: "44602999872",
    GITHUB_RUN_ATTEMPT: "1",
    H2A_TEST_EXPECTED_SHA: head,
  };
  const m17 = m17Context(REPO_ROOT, env);
  const bulk = bulkContext(REPO_ROOT, env);

  // Same exact Node version passes both M17 and bulk provenance checks.
  assert.doesNotThrow(() =>
    verifyProofContext({ ...m17, node: "v22.23.4" }, { ...m17, node: "v22.23.4" }, "M17 proof provenance/source inputs differ"));
  assert.doesNotThrow(() =>
    verifyProofContext({ ...bulk, node: "v24.22.1" }, { ...bulk, node: "v24.22.1" }, "bulk proof provenance/source inputs differ"));

  // Patch drift (e.g. mixed ubuntu-24.04 runner images caching v22.23.4 vs
  // v22.23.5 or v24.22.2 vs v24.22.3) fails closed on identical source inputs.
  assert.throws(
    () => verifyProofContext({ ...m17, node: "v24.22.2" }, { ...m17, node: "v24.22.3" }, "M17 proof provenance/source inputs differ"),
    /M17 proof provenance\/source inputs differ/,
  );
  assert.throws(
    () => verifyProofContext({ ...bulk, node: "v22.23.4" }, { ...bulk, node: "v22.23.5" }, "bulk proof provenance/source inputs differ"),
    /bulk proof provenance\/source inputs differ/,
  );
});

test("the bulk seal step assembles a split tree and keeps the whole proof of an older backfilled tree", () => {
  const seal = readWorkflow("node-qualification.yml").jobs["bulk-qualification"].steps
    .find((step) => step.name === "Seal the bulk proof from both halves").run;
  const root = mkdtempSync(join(tmpdir(), "bulk-seal-"));
  const run = () => spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", seal], { cwd: root, encoding: "utf8" });
  const sealed = join(root, "tmp/bulk-export/proof.json");
  try {
    mkdirSync(join(root, "tmp/bulk-parts/1"), { recursive: true });
    writeFileSync(join(root, "tmp/bulk-parts/1/proof.json"), "whole proof of the older tree\n");
    assert.equal(run().status, 0);
    assert.equal(readFileSync(sealed, "utf8"), "whole proof of the older tree\n");
    rmSync(join(root, "tmp/bulk-export"), { recursive: true });
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts/ci-bulk-merge.mjs"), "process.exit(3);\n");
    assert.equal(run().status, 3, "a split tree must assemble both halves, never copy one");
    assert.equal(existsSync(sealed), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

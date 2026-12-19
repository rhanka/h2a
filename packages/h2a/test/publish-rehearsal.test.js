/**
 * SPEC (owner decision 16/10, "publish rehearsal", option A): the 0.98.6
 * publish failed four times, each time in a part of the publish path that had
 * never run before a real tag — a hard-coded smoke pin, track missing from
 * the registry during verify, track rebuilt without dev types in publish, a
 * relative tarball path parsed as a GitHub shorthand. The rehearsal workflow
 * (.github/workflows/publish-rehearsal.yml) runs that whole path on every
 * pull request with `npm publish --dry-run` and no registry credentials.
 *
 * This file pins that the rehearsal CANNOT DRIFT from the real publish: the
 * four per-package publish BODIES are byte-identical to release.yml's publish
 * job except for `--dry-run` and the default prerelease tag, in the same installable order
 * (track, h2a-runtime, h2a, h2a-cli), with the same npm version, the same
 * backfill logic, and no credentials. Two DELIBERATE differences are pinned
 * the other way: the rehearsal has NO idempotent skip (it always dry-runs,
 * even when the version is already on npm — otherwise non-bump PRs rehearse
 * nothing) and NO visibility wait (`--dry-run` never lands, so 18x10s would
 * sleep ~170 s per package). A reintroduced defect (workspace repack, bare
 * tarball path, lost backfill tag, reordered publish, reintroduced skip or
 * wait) changes one side and fails here.
 *
 * Parse both workflows with a real YAML parser, then execute their four
 * rehearsal bodies with a controlled npm fixture. No network, no registry,
 * no skip: every assertion below either passes or fails.
 */
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const RELEASE = YAML.parse(
  readFileSync(resolve(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8"),
);
const REHEARSAL = YAML.parse(
  readFileSync(resolve(REPO_ROOT, ".github", "workflows", "publish-rehearsal.yml"), "utf8"),
);

/** The six release packages in installable publish order. */
const PACKAGES = [
  ["@sentropic/track", "sentropic-track-"],
  ["@sentropic/h2a-runtime", "sentropic-h2a-runtime-"],
  ["@sentropic/h2a", "sentropic-h2a-"],
  ["@sentropic/h2a-cli", "sentropic-h2a-cli-"],
  ["@sentropic/focus", "sentropic-focus-"],
  ["@sentropic/cli", "sentropic-cli-"],
];

/**
 * The EFFECTIVE script of a step: comment lines stripped, whitespace trimmed.
 * Same execution-contract definition as release-workflow.test.js.
 */
function effectiveScript(run) {
  return String(run)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function publishStepFor(job, tarballPrefix, what) {
  // The full tarball file spec disambiguates: "sentropic-h2a-" is a prefix of
  // the runtime and cli tarballs, so a bare-prefix match is ambiguous.
  const marker = '"./dist-tarballs/' + tarballPrefix + '${v}.tgz"';
  const holders = (job.steps ?? []).filter(
    (step) =>
      String(step.run ?? "").includes("npm publish") && String(step.run ?? "").includes(marker),
  );
  assert.equal(
    holders.length,
    1,
    `${what}: exactly one publish step must ship "./dist-tarballs/${tarballPrefix}..." — zero means the package is unpublished, two means the order pin is ambiguous`,
  );
  return holders[0];
}

test("rehearsal triggers on every PR to main, plus dispatch", () => {
  const on = REHEARSAL.on;
  assert.ok(on?.pull_request, "the rehearsal must run on pull_request");
  assert.ok("workflow_dispatch" in (on ?? {}), "the rehearsal must also run on workflow_dispatch");
  assert.deepEqual(on.pull_request.branches, ["main"]);
  assert.equal(on.pull_request.paths, undefined);
  assert.equal(on.pull_request["paths-ignore"], undefined);
});

// C2a (sota-150 gate r2 §1 "C2 — companion coverage"): the host, rehearsal, Focus
// and smoke workflows qualify a base edit into main (or an ambiguous edit
// targeting main) as a fresh merge, isolate every other edit from cancellation,
// and keep PR-only packaging, published smoke, push and dispatch behavior.
const WORKFLOWS_DIR = resolve(REPO_ROOT, ".github", "workflows");
const readWorkflow = (file) => readFileSync(resolve(WORKFLOWS_DIR, file), "utf8");
const COMPANIONS = {
  native: { file: "native-host-equipment.yml", on: ["pull_request"], mainOnly: true, jobs: ["scoped-hosts"] },
  rehearsal: { file: "publish-rehearsal.yml", on: ["pull_request", "workflow_dispatch"], mainOnly: true, jobs: ["rehearse-publish"], permissions: { contents: "read" } },
  focus: { file: "focus-dossier.yml", on: ["pull_request", "push"], mainOnly: false, gate: ["edit-gate"], jobs: ["edit-gate", "portable-focus"], permissions: { contents: "read" } },
  smoke: { file: "smoke.yml", on: ["pull_request", "push", "workflow_dispatch"], mainOnly: false, gate: ["edit-gate"], jobs: ["edit-gate", "build-candidate", "smoke-install"] },
};
const companionSources = () => Object.fromEntries(Object.entries(COMPANIONS).map(([key, spec]) => [key, readWorkflow(spec.file)]));

// Minimal GitHub expression evaluator: quoted literals, github/needs/matrix
// lookups (missing → null), !, ==, !=, &&, ||, grouping, format() and always().
// Actions compares strings case-insensitively ('MAIN' == 'main'): `fold`
// models that by lowercasing every string operand; env values keep their case.
function gha(expr, ctx, { fold = true } = {}) {
  const low = (v) => (fold && typeof v === "string" ? v.toLowerCase() : v);
  const at = (path) => low(path.split(".").reduce((v, k) => (v != null && Object.hasOwn(v, k) ? v[k] : null), ctx));
  const format = (template, ...args) => String(template).replace(/\{(\d+)\}/g, (_, i) => String(args[i] ?? ""));
  const js = expr.split(/('(?:[^']|'')*')/).map((part, i) => (i % 2
    ? JSON.stringify(low(part.slice(1, -1).replaceAll("''", "'")))
    : part.replace(/\b(?:github|needs|matrix)(?:\.[A-Za-z_][\w-]*)+/g, (path) => `at(${JSON.stringify(path)})`))).join("");
  assert.doesNotMatch(js.replace(/"(?:[^"\\]|\\.)*"/g, ""), /[^\s!=&|()a-z,.0-9]/i, `unsupported expression: ${expr}`);
  return new Function("at", "format", "always", `return (${js});`)(at, format, () => true);
}
function field(raw, ctx, opts) {
  if (typeof raw !== "string") return raw;
  const whole = /^\$\{\{([\s\S]*)\}\}$/.exec(raw.trim());
  if (whole && !whole[1].includes("${{")) return gha(whole[1], ctx, opts);
  return raw.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, inner) => String(gha(inner, ctx, opts) ?? ""));
}
function triggers(workflow, github) {
  if (!Object.hasOwn(workflow.on ?? {}, github.event_name)) return false;
  const trigger = workflow.on[github.event_name] ?? {};
  if (github.event_name === "push") return !trigger.branches || trigger.branches.includes(github.ref_name);
  if (github.event_name !== "pull_request") return true;
  const types = trigger.types ?? ["opened", "synchronize", "reopened"];
  return types.includes(github.event.action)
    && (!trigger.branches || trigger.branches.includes(github.event.pull_request.base.ref));
}
// A job condition without a status function gets an implicit success().
function jobIf(job) {
  const expr = job.if === undefined ? "success()" : String(job.if).replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, "$1");
  return `\${{ ${/\b(always|success|failure|cancelled)\(\)/.test(expr) ? expr : `success() && (${expr})`} }}`;
}
// A job that declares outputs (the edit gate) runs its id'd bash steps for real,
// with env values evaluated without case folding, exactly as the runner would.
function runGate(job, ctx) {
  const outputs = {};
  const dir = mkdtempSync(resolve(tmpdir(), "c2a-gate-"));
  try {
    for (const step of job.steps.filter((s) => s.id && s.run)) {
      const file = resolve(dir, `${step.id}.out`);
      writeFileSync(file, "");
      const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, String(field(v, ctx, { fold: false }) ?? "")]));
      const out = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { env: { PATH: process.env.PATH, ...env, GITHUB_OUTPUT: file }, encoding: "utf8" });
      assert.equal(out.status, 0, `gate step ${step.id}: ${out.stderr}`);
      const lines = Object.fromEntries(readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
      for (const [name, value] of Object.entries(job.outputs)) {
        outputs[name] = String(value).replace(/\$\{\{\s*steps\.([\w-]+)\.outputs\.([\w-]+)\s*\}\}/, (m, sid, key) => (sid === step.id ? lines[key] ?? "" : m));
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  return outputs;
}
// Schedules jobs in file order (needs precede dependents in these workflows).
// `override` pins chosen upstream results, e.g. a failed candidate build.
function schedule(workflow, github, override = {}) {
  const ctx = { github, needs: {} };
  const jobs = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const upstream = [job.needs ?? []].flat().map((n) => ctx.needs[n]?.result);
    const raw = jobIf(job).replace(/success\(\)/g, String(upstream.every((r) => r === "success")));
    const runs = Boolean(field(raw, ctx));
    ctx.needs[id] = { result: runs ? "success" : "skipped", outputs: runs && job.outputs ? runGate(job, ctx) : {} };
    if (override[id]) ctx.needs[id] = { ...ctx.needs[id], result: override[id] };
    if (runs) jobs.push(id);
  }
  return { jobs, ctx };
}
const scheduled = (workflow, github) => schedule(workflow, github).jobs;
function companionContext(workflow, { event = "pull_request", action = "opened", baseRef = "main", changes, ref } = {}) {
  const number = 1177;
  const run_id = "50500000001";
  if (event !== "pull_request") {
    return { workflow: workflow.name, event_name: event, ref: ref ?? "refs/heads/main", ref_name: (ref ?? "refs/heads/main").replace(/^refs\/heads\//, ""), run_id, event: {} };
  }
  const payload = { action, pull_request: { number, base: { ref: baseRef }, head: { ref: "feat/example" } } };
  if (changes !== undefined) payload.changes = changes;
  return { workflow: workflow.name, event_name: event, ref: `refs/pull/${number}/merge`, ref_name: `${number}/merge`, run_id, event: payload };
}
// Every concurrency block (workflow level, or each job and matrix leg) as
// [group, cancel]; groups are lowercased since folding applies to them.
function concurrencyOf(workflow, github) {
  const { ctx } = schedule(workflow, github);
  const blocks = workflow.concurrency ? [[workflow.concurrency, [{}]]] : [];
  for (const job of Object.values(workflow.jobs)) {
    if (job.concurrency) blocks.push([job.concurrency, (job.strategy?.matrix?.os ?? [null]).map((os) => (os ? { os } : {}))]);
  }
  assert.ok(blocks.length, "a concurrency block exists");
  return blocks.flatMap(([c, legs]) => legs.map((matrix) => [
    String(field(c.group, { ...ctx, matrix })).toLowerCase(), field(c["cancel-in-progress"], { ...ctx, matrix }),
  ]));
}
// Smoke keeps the ref group; the others key on the PR number or run ID.
const groupSuffix = (key, github, qualifying) => (qualifying
  ? (key === "smoke" ? github.ref : `-pr-${github.event.pull_request.number}`)
  : (key === "smoke" ? `-${github.run_id}` : `-run-${github.run_id}`));
function assertGroups(key, workflow, github, qualifying, label) {
  for (const [group, cancel] of concurrencyOf(workflow, github)) {
    assert.ok(group.endsWith(groupSuffix(key, github, qualifying).toLowerCase()), `${label}: group ${group}`);
    assert.equal(cancel, qualifying, `${label}: cancel-in-progress`);
  }
}

const RETARGET = { base: { ref: { from: "feat/parent" }, sha: { from: "1".repeat(40) } } };
const QUALIFYING_PR = [
  ["opened", {}],
  ["synchronize", { action: "synchronize" }],
  ["reopened", { action: "reopened" }],
  ["retarget into main", { action: "edited", changes: RETARGET }],
  ["retarget + title into main", { action: "edited", changes: { ...RETARGET, title: { from: "old" } } }],
  ["retarget + body into main", { action: "edited", changes: { ...RETARGET, body: { from: "old" } } }],
  ["ambiguous edit (no changes)", { action: "edited" }],
  ["ambiguous edit (empty changes)", { action: "edited", changes: {} }],
  ["ambiguous edit (unknown key)", { action: "edited", changes: { unknown_field: { from: "x" } } }],
];
const NONQUALIFYING_EDITS = [
  ["title-only into main", { action: "edited", changes: { title: { from: "old" } } }],
  ["body-only into main", { action: "edited", changes: { body: { from: null } } }],
  ["title+body into main", { action: "edited", changes: { title: { from: "a" }, body: { from: "b" } } }],
  ["retarget between feature branches", { action: "edited", baseRef: "feat/other", changes: RETARGET }],
  ["edited away from main", { action: "edited", baseRef: "feat/other", changes: { base: { ref: { from: "main" } } } }],
  ["ambiguous edit targeting a feature branch", { action: "edited", baseRef: "feat/other" }],
  // Expressions would fold MAIN onto main; the base test must be exact.
  ["retarget into MAIN (distinct base, case only)", { action: "edited", baseRef: "MAIN", changes: RETARGET }],
  ["ambiguous edit targeting MAIN", { action: "edited", baseRef: "MAIN" }],
];

function assertCompanionContract(sources) {
  for (const [key, spec] of Object.entries(COMPANIONS)) {
    const workflow = YAML.parse(sources[key]);
    assert.deepEqual(Object.keys(workflow.on ?? {}).sort(), [...spec.on].sort(), `${key}: triggers`);
    assert.deepEqual(workflow.on.pull_request.types, ["opened", "synchronize", "reopened", "edited"], `${key}: PR types`);
    assert.deepEqual(workflow.on.pull_request.branches, spec.mainOnly ? ["main"] : undefined, `${key}: PR targets`);
    assert.deepEqual(workflow.permissions, spec.permissions, `${key}: permissions`);
    for (const [label, opts] of QUALIFYING_PR) {
      const github = companionContext(workflow, opts);
      assert.equal(triggers(workflow, github), true, `${key} ${label}: triggers`);
      assert.deepEqual(scheduled(workflow, github), spec.jobs, `${key} ${label}: qualifies the new merge`);
      assertGroups(key, workflow, github, true, `${key} ${label}: supersedes`);
    }
    for (const [label, opts] of NONQUALIFYING_EDITS) {
      const github = companionContext(workflow, opts);
      if (!triggers(workflow, github)) {
        assert.ok(spec.mainOnly && opts.baseRef, `${key} ${label}: must trigger`);
        continue;
      }
      assert.deepEqual(scheduled(workflow, github), spec.gate ?? [], `${key} ${label}: no qualification`);
      assertGroups(key, workflow, github, false, `${key} ${label}: isolated`);
      const { ctx } = schedule(workflow, github);
      const needs = Object.fromEntries(Object.entries(ctx.needs).map(([name, n]) => [name, { ...n, result: "success" }]));
      for (const [id, job] of Object.entries(workflow.jobs)) {
        if ((spec.gate ?? []).includes(id)) continue;
        assert.equal(Boolean(field(jobIf(job).replace(/success\(\)/g, "true"), { github, needs })), false, `${key} ${label}: ${id} must guard itself`);
      }
    }
    const away = companionContext(workflow, { baseRef: "feat/other" });
    if (spec.mainOnly) assert.equal(triggers(workflow, away), false, `${key}: never runs off main`);
    else {
      assert.deepEqual(scheduled(workflow, away), spec.jobs, `${key}: keeps non-edit PR targets`);
      assertGroups(key, workflow, away, true, `${key}: keeps non-edit PR targets`);
    }
  }
  const focus = YAML.parse(sources.focus);
  const focusPush = companionContext(focus, { event: "push" });
  assert.deepEqual(scheduled(focus, focusPush).filter((id) => id !== "edit-gate"), ["portable-focus"]);
  assertGroups("focus", focus, focusPush, false, "focus push");
  const rehearsal = YAML.parse(sources.rehearsal);
  const dispatch = companionContext(rehearsal, { event: "workflow_dispatch" });
  assert.deepEqual(scheduled(rehearsal, dispatch), ["rehearse-publish"]);
  assertGroups("rehearsal", rehearsal, dispatch, false, "rehearsal dispatch");
  const smoke = YAML.parse(sources.smoke);
  for (const event of ["push", "workflow_dispatch"]) {
    const github = companionContext(smoke, { event });
    assert.deepEqual(scheduled(smoke, github).filter((id) => id !== "edit-gate"), ["smoke-install"], `smoke ${event}: published smoke only`);
    assertGroups("smoke", smoke, github, true, `smoke ${event}: concurrency`);
  }
  const download = smoke.jobs["smoke-install"].steps.filter((step) => String(step.uses ?? "").startsWith("actions/download-artifact"));
  assert.deepEqual(download.map((step) => step.if), ["github.event_name == 'pull_request'"], "PR-only candidate download");
  assert.ok(smoke.jobs["build-candidate"].steps.some((step) => String(step.run ?? "").includes("pack-candidate.mjs")));
  assertSmokeInstalls(smoke);
}

// C2a review: scheduling smoke-install is not evidence of smoke. A qualifying PR
// must install its own run's candidate, push and dispatch the published package,
// every event must drive the installed CLI, and a failed candidate must fail.
const CANDIDATES = ["track", "h2a-runtime", "h2a", "h2a-cli", "focus"];
function runStep(step, cwd, bin) {
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { cwd, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, NPM_LOG: resolve(cwd, "npm.log") } });
}
function assertSmokeInstalls(smoke) {
  const steps = smoke.jobs["smoke-install"].steps;
  const find = (cond, label) => { const i = steps.findIndex(cond); assert.ok(i >= 0, `smoke-install: ${label}`); return i; };
  const runs = (i) => String(steps[i].run ?? "");
  const download = find((s) => String(s.uses ?? "").startsWith("actions/download-artifact"), "candidate download");
  const prInstall = find((s) => s.if === "github.event_name == 'pull_request'" && /npm i(nstall)? -g/.test(s.run ?? ""), "PR candidate install");
  const published = find((s) => s.if === "github.event_name != 'pull_request'" && /npm i(nstall)? -g @sentropic\/h2a@latest/.test(s.run ?? ""), "published install");
  const verbs = find((s) => s.if === undefined && /\bh2a version\b/.test(s.run ?? ""), "CLI verbs on every event");
  assert.ok(download < prInstall && prInstall < verbs && published < verbs, "install before the CLI checks");
  for (const verb of ["h2a --help", "h2a --version", "h2a hosts", "h2a mcp-tools", "h2a init", "h2a register", "h2a discover", "h2a host setup", "h2a doctor"]) {
    assert.ok(runs(verbs).includes(verb), `CLI checks run ${verb}`);
  }
  assert.match(runs(published), /\bh2a --help\b/, "published binary runs");
  // Execute the PR install step against a fixture candidate directory.
  const lab = mkdtempSync(resolve(tmpdir(), "c2a-smoke-"));
  try {
    const bin = resolve(lab, "bin");
    const work = resolve(lab, "work");
    mkdirSync(bin);
    mkdirSync(resolve(work, "dist-tarballs"), { recursive: true });
    writeFileSync(resolve(bin, "npm"), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$NPM_LOG"\n', { mode: 0o755 });
    writeFileSync(resolve(bin, "h2a"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    for (const name of [...CANDIDATES, "cli"]) writeFileSync(resolve(work, "dist-tarballs", `sentropic-${name}-0.98.13-rc.9.tgz`), "");
    const ok = runStep(steps[prInstall], work, bin);
    assert.equal(ok.status, 0, `PR install: ${ok.stderr}`);
    const args = readFileSync(resolve(work, "npm.log"), "utf8").trim().split("\n");
    assert.deepEqual(args, ["i", "-g", ...CANDIDATES.map((name) => resolve(work, "dist-tarballs", `sentropic-${name}-0.98.13-rc.9.tgz`))], "one transaction over this run's candidate");
    rmSync(resolve(work, "npm.log"));
    rmSync(resolve(work, "dist-tarballs", "sentropic-h2a-cli-0.98.13-rc.9.tgz"));
    assert.notEqual(runStep(steps[prInstall], work, bin).status, 0, "a missing candidate fails the install");
    assert.throws(() => readFileSync(resolve(work, "npm.log")), "nothing installed without the full candidate");
  } finally { rmSync(lab, { recursive: true, force: true }); }
  // A failed candidate build still schedules smoke-install, which then fails.
  const stepIf = (step, ctx) => step.if !== undefined && Boolean(field(`\${{ ${step.if} }}`, ctx));
  const failing = (ctx) => steps.filter((s) => stepIf(s, ctx) && /^\s*exit 1\s*$/m.test(s.run ?? ""));
  const pr = companionContext(smoke, {});
  const broken = schedule(smoke, pr, { "build-candidate": "failure" });
  assert.ok(broken.jobs.includes("smoke-install"), "a failed candidate cannot skip the consumer to green");
  assert.equal(failing(broken.ctx).length, 1, "a failed candidate fails smoke-install");
  assert.equal(failing(schedule(smoke, pr).ctx).length, 0, "a built candidate does not fail");
  assert.equal(failing(schedule(smoke, companionContext(smoke, { event: "push" })).ctx).length, 0, "push does not fail");
}

test("C2a: host, rehearsal, Focus and smoke workflows qualify base edits into main and isolate other edits", () => {
  assertCompanionContract(companionSources());
  const scanner = YAML.parse(readWorkflow("no-coauthor-trailer.yml"));
  assert.ok(scanner.on.pull_request.types.includes("edited"), "metadata scanning keeps every edit");
});

test("C2a negative controls reject lost retargets, shared metadata cancellation and unguarded smoke", () => {
  const sources = companionSources();
  const mutations = [
    ["native drops edited", "native", (src) => src.replace("types: [opened, synchronize, reopened, edited]", "types: [opened, synchronize, reopened]")],
    ["rehearsal metadata edit shares the PR group", "rehearsal", (src) => src.replace(/group: [\s\S]*?\n  cancel-in-progress/, "group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id) }}\n  cancel-in-progress")],
    ["focus qualifies edits off main", "focus", (src) => src.replace('[ "$BASE" != main ] || ', "")],
    ["focus gate folds case", "focus", (src) => src.replace('[ "$BASE" != main ]', '[ "${BASE,,}" != main ]')],
    ["focus decides in an expression again", "focus", (src) => src.replace("if: needs.edit-gate.outputs.run == 'true'", "if: github.event.action != 'edited' || github.event.pull_request.base.ref == 'main'")],
    ["focus drops retarget+metadata qualification", "focus", (src) => src.replace('[ "$HAS_BASE" != true ] && ', "")],
    ["focus schedules a metadata-only edit", "focus", (src) => src.replace('[ "$HAS_META" = true ]', "false")],
    ["smoke-install loses its guard", "smoke", (src) => src.replace("if: always() && needs.edit-gate.outputs.run == 'true'", "if: always()")],
    ["smoke cancels on metadata edits", "smoke", (src) => src.replace("cancel-in-progress: ${{ needs.edit-gate.outputs.run == 'true' }}", "cancel-in-progress: true")],
    ["smoke group folds MAIN", "smoke", (src) => src.replace("smoke-${{ matrix.os }}-${{ needs.edit-gate.outputs.run == 'true'", "smoke-${{ matrix.os }}-${{ github.event.pull_request.base.ref == 'main'")],
    ["smoke drops published push smoke", "smoke", (src) => src.replace("npm i -g @sentropic/h2a@latest", "true")],
    ["smoke drops the candidate install", "smoke", (src) => src.replace('npm i -g "${tarballs[@]}"', "true")],
    ["smoke tolerates a missing candidate tarball", "smoke", (src) => src.replace('test "${#found[@]}" -eq 1 && test -f "${found[0]}"', "true")],
    ["smoke installs every candidate tarball", "smoke", (src) => src.replace("for name in track h2a-runtime h2a h2a-cli focus; do", "for name in track h2a-runtime h2a h2a-cli focus cli; do")],
    ["smoke drops the CLI checks", "smoke", (src) => src.replace(/\n {6}- name: CLI verbs exit 0[\s\S]*$/, "\n")],
    ["smoke skips the consumer on a failed candidate", "smoke", (src) => src.replace("if: always() && needs.edit-gate.outputs.run == 'true'", "if: always() && needs.edit-gate.outputs.run == 'true' && (needs.build-candidate.result == 'success' || github.event_name != 'pull_request')")],
    ["smoke passes on a failed candidate", "smoke", (src) => src.replace(/\n {6}- name: A failed or missing PR candidate[\s\S]*?exit 1\n/, "\n")],
  ];
  for (const [label, key, mutate] of mutations) {
    const mutated = mutate(sources[key]);
    assert.notEqual(mutated, sources[key], `negative control "${label}" must mutate ${key}`);
    assert.throws(() => assertCompanionContract({ ...sources, [key]: mutated }), `negative control "${label}" must fail`);
  }
});

test("the rehearsal stamps a unique CI version after build and before packing", () => {
  const steps = REHEARSAL.jobs["rehearse-publish"].steps;
  const stamp = steps.findIndex((step) => step.run === "node scripts/rehearsal-version.mjs");
  const build = steps.findIndex((step) => step.run === "npm run build");
  const pack = steps.findIndex((step) => String(step.run ?? "").includes("node scripts/pack-candidate.mjs"));
  assert.ok(build < stamp && stamp < pack, "stamp must run between build and pack");
  assert.equal(steps[stamp].if, undefined);
  assert.equal(steps[stamp]["continue-on-error"], undefined);
  assert.ok(!JSON.stringify(RELEASE).includes("rehearsal-version"), "release never stamps rehearsal versions");
});

test("the rehearsal job carries its required-style check name", () => {
  const job = REHEARSAL.jobs?.["rehearse-publish"];
  assert.ok(job, "publish-rehearsal.yml must contain a rehearse-publish job");
  assert.equal(
    job.name,
    "Publish rehearsal (dry-run)",
    "the check name is what the owner adds to branch protection — pin it exactly",
  );
});

test("the rehearsal publishes the six release packages in installable dependency order", () => {
  const job = REHEARSAL.jobs["rehearse-publish"];
  const indexOf = (tarballPrefix) =>
    (job.steps ?? []).findIndex(
      (step) =>
        String(step.run ?? "").includes("npm publish") &&
        String(step.run ?? "").includes('"./dist-tarballs/' + tarballPrefix + '${v}.tgz"'),
    );
  const order = PACKAGES.map(([, prefix]) => indexOf(prefix));
  for (const [i, idx] of order.entries()) {
    assert.ok(idx !== -1, `the rehearsal must dry-run publish ${PACKAGES[i][0]}`);
  }
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
    "the rehearsal dry-run order must be track, h2a-runtime, h2a, h2a-cli — the installable order of the publish job",
  );
  assert.deepEqual(
    order.map((idx) => job.steps[idx].name),
    [
      "Rehearse @sentropic/track publish (dry-run)",
      "Rehearse @sentropic/h2a-runtime publish (dry-run)",
      "Rehearse @sentropic/h2a publish (dry-run)",
      "Rehearse @sentropic/h2a-cli publish (dry-run)",
      "Rehearse @sentropic/focus publish (dry-run)",
      "Rehearse @sentropic/cli publish (dry-run)",
    ],
  );
});

test("each rehearsal shares the release publish body except dry-run and the default prerelease tag", () => {
  // The anti-drift core: the rehearsal runs the publish job's inner publish
  // BODY (tag/backfill logic, sha256 re-check, npm publish invocation) line
  // by line with `--dry-run` added and an explicit default prerelease tag.
  // The version stamp runs before packing; packing and verification stay shared.
  // Two other DELIBERATE
  // differences are excluded from the comparison and pinned separately
  // below: the publish job's outer idempotent skip (`if npm view
  // "<pkg>@$v" version ... already on registry; skipping ... else ... fi`)
  // and its trailing visibility wait (`for attempt in $(seq 1 18) ...
  // sleep 10 ... done`). The rehearsal has neither: it always dry-runs
  // (otherwise non-bump PRs rehearse nothing) and never waits on a dry-run
  // (which never lands). A reintroduced workspace repack (0.98.6 TS2688), a
  // bare tarball path (0.98.6 git shorthand) or a dropped backfill tag
  // changes a body line on one side and fails here.
  const publish = RELEASE.jobs.publish;
  const rehearsal = REHEARSAL.jobs["rehearse-publish"];
  for (const [packageName, tarballPrefix] of PACKAGES) {
    const real = publishStepFor(publish, tarballPrefix, "publish");
    const dry = publishStepFor(rehearsal, tarballPrefix, "rehearsal");
    assert.equal(dry.shell, "bash");
    assert.equal(dry["working-directory"], undefined);
    assert.equal(dry.env, undefined);
    assert.equal(dry.if, undefined, "a rehearsal publish with `if:` can disable itself green");
    assert.equal(
      dry["continue-on-error"],
      undefined,
      "a rehearsal publish with continue-on-error reads a failed dry-run green",
    );
    const realLines = effectiveScript(real.run);
    const dryLines = effectiveScript(dry.run);
    assert.equal(dryLines.filter((line) => line === 'tagArgs="--tag rehearsal"').length, 1,
      "npm requires an explicit tag for the unique prerelease");
    const comparableDryLines = dryLines.map((line) => line === 'tagArgs="--tag rehearsal"' ? 'tagArgs=""' : line);
    // Deliberate absences first: the rehearsal must neither skip nor wait.
    assert.ok(
      !dryLines.some((line) => line.includes("already on registry; skipping")),
      `${packageName}: the rehearsal must not short-circuit when the version is already on npm — it always dry-runs`,
    );
    assert.ok(
      !dryLines.some((line) => line.includes(`"${packageName}@$v" version`)),
      `${packageName}: the rehearsal must not probe the version-existence guard (the backfill dist-tags.latest probe stays)`,
    );
    assert.ok(
      !dryLines.some((line) => line.includes("wait-npm-visibility.mjs") || line.startsWith("for attempt in $(seq 1 18)")),
      `${packageName}: the rehearsal must not carry the visibility wait — --dry-run never lands`,
    );
    assert.ok(
      !dryLines.some((line) => line === "sleep 10" || line.includes("not visible on registry") || line.includes("--warn-only")),
      `${packageName}: the rehearsal must not sleep or warn on registry visibility`,
    );
    // Extract the publish BODY from the real step: the version line plus the
    // lines between the guard `else` and the guard-closing `fi` that stands
    // right before the visibility wait. Anything else in the real step is the
    // pinned-deliberate guard/wait, not the publish body.
    const elseIdx = realLines.findIndex((line) => line === "else");
    const waitIdx = realLines.findIndex((line) => line.startsWith("node scripts/wait-npm-visibility.mjs"));
    assert.ok(elseIdx !== -1, `${packageName}: the publish step must keep its idempotent guard (else not found)`);
    assert.ok(waitIdx !== -1, `${packageName}: the publish step must keep its visibility wait (wait-npm-visibility.mjs not found)`);
    assert.equal(
      realLines[waitIdx - 1],
      "fi",
      `${packageName}: the guard-closing fi must stand right before the visibility wait`,
    );
    const realBody = [realLines[0], ...realLines.slice(elseIdx + 1, waitIdx - 1)];
    assert.equal(
      dryLines.length,
      realBody.length,
      `${packageName}: the rehearsal body must have exactly as many effective lines as the publish body (same commands, no more, no fewer)`,
    );
    const differing = realBody.filter((line, i) => comparableDryLines[i] !== line);
    assert.equal(
      differing.length,
      1,
      `${packageName}: exactly ONE effective body line may differ between rehearsal and publish — the npm publish invocation gaining --dry-run (got ${differing.length})`,
    );
    const at = realBody.findIndex((line, i) => comparableDryLines[i] !== line);
    assert.equal(
      dryLines[at],
      realBody[at].replace(" $tagArgs;", " $tagArgs --dry-run;"),
      `${packageName}: the single differing body line must be the publish invocation with --dry-run appended after $tagArgs`,
    );
    assert.ok(
      dryLines[at].includes("npm publish") && dryLines[at].includes("--dry-run"),
      `${packageName}: the differing body line must be the dry-run publish`,
    );
  }
});

test("every rehearsal npm publish is a dry-run — nothing here may ever publish", () => {
  const rehearsal = REHEARSAL.jobs["rehearse-publish"];
  const publishes = (rehearsal.steps ?? []).filter((step) =>
    String(step.run ?? "").includes("npm publish"),
  );
  assert.equal(publishes.length, 6, "the rehearsal must dry-run exactly the six release publishes");
  for (const step of publishes) {
    for (const line of effectiveScript(step.run)) {
      // Actual invocations address the tarball file spec; the failure-report
      // echo merely MENTIONS npm publish and carries no --dry-run.
      if (line.includes('npm publish "./dist-tarballs/')) {
        assert.ok(
          line.includes("--dry-run"),
          `rehearsal line publishes without --dry-run: ${line}`,
        );
      }
    }
  }
});

test("the rehearsal uses the same npm version and Node floor as the publish job", () => {
  const publish = RELEASE.jobs.publish;
  const rehearsal = REHEARSAL.jobs["rehearse-publish"];
  const npmStep = (job) =>
    (job.steps ?? []).find((step) => String(step.run ?? "").includes("npm install -g npm@"));
  assert.equal(
    String(npmStep(rehearsal)?.run ?? "").trim(),
    String(npmStep(publish)?.run ?? "").trim(),
    "the rehearsal must install the same npm version as publish (the shorthand-parsing behaviour is npm-version dependent)",
  );
  assert.ok(
    String(npmStep(rehearsal)?.run ?? "").includes("npm@^11.15.0"),
    "the pinned npm floor (trusted-publishing support) must stay identical on both sides",
  );
  const nodeOf = (job) =>
    (job.steps ?? []).find((step) => String(step.uses ?? "").startsWith("actions/setup-node"));
  assert.equal(
    nodeOf(rehearsal)?.with?.["node-version"],
    "22",
    "the rehearsal runs the publish job's Node floor (owner decision 2026-10-12: minimum Node 22, including publish)",
  );
  assert.equal(
    nodeOf(rehearsal)?.with?.["node-version"],
    nodeOf(publish)?.with?.["node-version"],
  );
});

test("the rehearsal packs the six release tarballs exactly like verify, then smokes them", () => {
  const verify = RELEASE.jobs.verify;
  const rehearsal = REHEARSAL.jobs["rehearse-publish"];
  const verifyPack = (verify.steps ?? []).find((step) =>
    String(step.run ?? "").includes("node scripts/pack-candidate.mjs"),
  );
  const rehearsalPack = (rehearsal.steps ?? []).find((step) =>
    String(step.run ?? "").includes("node scripts/pack-candidate.mjs"),
  );
  assert.ok(verifyPack && rehearsalPack, "both verify and the rehearsal must pack the workspaces");
  for (const pkg of ["@sentropic/h2a", "@sentropic/h2a-runtime", "@sentropic/h2a-cli", "@sentropic/track", "@sentropic/focus", "@sentropic/cli"]) {
    assert.ok(
      readFileSync(resolve(REPO_ROOT, "scripts/pack-candidate.mjs"), "utf8").includes(pkg.replace("@sentropic/", "'") + "'"),
      `the rehearsal must pack ${pkg} — the dry-run publish MUST address these exact bytes`,
    );
  }
  assert.ok(
    String(rehearsalPack.run).includes("(cd dist-tarballs && sha256sum *.tgz > sha256sums.txt"),
    "the rehearsal must write the same sha256 manifest verify writes",
  );
  // Only the SHA source differs: verify ties the manifest to the resolved
  // release SHA, the rehearsal to its own checkout HEAD (no gated SHA exists
  // on a PR). Every other effective line must match.
  const verifyLines = effectiveScript(verifyPack.run);
  const rehearsalLines = effectiveScript(rehearsalPack.run);
  assert.equal(rehearsalLines.length, verifyLines.length, "no extra or missing packing commands");
  for (const [i, line] of verifyLines.entries()) {
    assert.equal(rehearsalLines[i], line.replace('${{ needs.resolve-release-sha.outputs.release-sha }}', '$(git rev-parse HEAD)'),
      `packing command ${i} must match release, except the checkout SHA source`);
  }
  const realSmoke = verify.steps.find((step) => step.run === "npm run smoke:artifact -- --tarballs dist-tarballs");
  assert.ok(realSmoke, "release and rehearsal must run the same artifact smoke command");
  const smoke = (rehearsal.steps ?? []).find(
    (step) => step.run === "npm run smoke:artifact -- --tarballs dist-tarballs",
  );
  assert.ok(
    smoke,
    "the rehearsal must run the packaged-artifact smoke on the packed tarballs (a hard-coded smoke pin then fails here, not at tag time)",
  );
  assert.equal(smoke.if, undefined);
});

test("the rehearsal builds before packing, like verify needs before pack", () => {
  // PR #335 rehearsal failure 2026-10-16: the rehearsal ran `npm ci` then
  // packed straight away while dist/ is gitignored — packages/h2a's prepack
  // (`node ../../scripts/check-focus-app.mjs && chmod +x dist/bin.js`) died
  // with `chmod: cannot access 'dist/bin.js'`. Verify never hits this
  // because typecheck (`npm run build -w @sentropic/track && tsc -b`) and
  // the npm test build gate (`npm run build`) always compile before pack;
  // the smoke PR path also runs `npm ci` then `npm run build` before pack.
  const rehearsal = REHEARSAL.jobs["rehearse-publish"];
  const steps = rehearsal.steps ?? [];
  const ciIdx = steps.findIndex((step) => String(step.run ?? "").trim() === "npm ci");
  const buildIdx = steps.findIndex((step) => String(step.run ?? "").trim() === "npm run build");
  const packIdx = steps.findIndex((step) => String(step.run ?? "").includes("node scripts/pack-candidate.mjs"));
  assert.ok(ciIdx !== -1, "the rehearsal must install dependencies with npm ci");
  assert.ok(buildIdx !== -1, "the rehearsal must build (npm run build) before packing — dist/ is gitignored");
  assert.ok(packIdx !== -1, "the rehearsal must pack the workspaces");
  assert.ok(
    ciIdx < buildIdx && buildIdx < packIdx,
    "order must be npm ci, then npm run build, then pack — otherwise prepack chmods a missing dist/bin.js",
  );
  assert.equal(steps[buildIdx].shell, "bash");
  assert.equal(steps[buildIdx].if, undefined);
});

test("the rehearsal re-checks the tarball sha256 tie before any dry-run publish", () => {
  const publish = RELEASE.jobs.publish;
  const rehearsal = REHEARSAL.jobs["rehearse-publish"];
  const real = (publish.steps ?? []).find((step) => String(step.run ?? "").includes("sha256sum --check"));
  const dry = (rehearsal.steps ?? []).find((step) => String(step.run ?? "").includes("sha256sum --check"));
  assert.ok(real && dry, "both publish and the rehearsal must verify the tarball sha256");
  const realLines = effectiveScript(real.run);
  const dryLines = effectiveScript(dry.run);
  assert.equal(dryLines.length, realLines.length);
  for (const [i, line] of realLines.entries()) {
    if (dryLines[i] === line) continue;
    // Only the gated-SHA source may differ (PR checkout HEAD vs gated SHA);
    // the check, the strictness and the refusal must be identical.
    assert.ok(
      line.includes("needs.verify.outputs.release-sha") && dryLines[i].includes("git rev-parse HEAD"),
      `only the SHA source may differ in the integrity control (line ${i}): ${line} vs ${dryLines[i]}`,
    );
  }
  const firstDryPublish = (rehearsal.steps ?? []).findIndex((step) =>
    String(step.run ?? "").includes("npm publish"),
  );
  assert.ok(
    (rehearsal.steps ?? []).indexOf(dry) < firstDryPublish,
    "the sha256 re-check must run BEFORE the first dry-run publish",
  );
});

test("the rehearsal always dry-runs the verified bytes: ./ file spec and backfill kept, skip and wait dropped", () => {
  // The publish job keeps its idempotent skip and its visibility wait; the
  // rehearsal deliberately keeps neither (pinned here): no skip so every PR
  // exercises the dry-run even when the version is already on npm, no wait
  // because a dry-run never lands. Everything else stays: verified tarball
  // bytes, unambiguous ./ file spec, backfill tag.
  const publish = RELEASE.jobs.publish;
  const rehearsal = REHEARSAL.jobs["rehearse-publish"];
  for (const [packageName, tarballPrefix] of PACKAGES) {
    const step = publishStepFor(rehearsal, tarballPrefix, "rehearsal");
    const run = String(step.run);
    assert.ok(
      !run.includes("--workspace"),
      `${packageName}: the rehearsal must never repack a workspace (0.98.6 TS2688: the publish job has no dev types)`,
    );
    assert.ok(
      run.includes(`npm publish "./dist-tarballs/${tarballPrefix}\${v}.tgz"`),
      `${packageName}: the rehearsal must address the verified tarball via an unambiguous ./ file spec (0.98.6: the bare form parsed as git shorthand)`,
    );
    assert.ok(
      run.includes("sha256sum --check --strict sha256sums.txt"),
      `${packageName}: the rehearsal must re-check the verified bytes before the dry-run`,
    );
    assert.ok(run.includes("--tag backfill"), `${packageName}: the rehearsal must keep the backfill tag logic`);
    assert.ok(
      !run.includes("already on registry; skipping"),
      `${packageName}: the rehearsal must not skip when the version is already on npm — it always dry-runs`,
    );
    assert.ok(
      !run.includes(`"${packageName}@$v" version`),
      `${packageName}: the rehearsal must not probe the version-existence guard`,
    );
    assert.ok(
      !run.includes("wait-npm-visibility.mjs") && !run.includes("seq 1 18") && !run.includes("sleep 10"),
      `${packageName}: the rehearsal must not wait on registry visibility`,
    );
    assert.ok(
      !run.includes("not visible on registry") && !run.includes("--warn-only"),
      `${packageName}: the rehearsal must not warn on registry visibility`,
    );
    // The real publish keeps both (the rehearsal diverges here by design).
    const real = publishStepFor(publish, tarballPrefix, "publish");
    const realRun = String(real.run);
    assert.ok(
      realRun.includes("already on registry; skipping"),
      `${packageName}: the real publish must keep its idempotent skip`,
    );
    const visibilityFlags = packageName === "@sentropic/focus" ? "" : " --warn-only";
    assert.ok(
      effectiveScript(realRun).includes(`node scripts/wait-npm-visibility.mjs --package "${packageName}@$v" --budget-seconds 300${visibilityFlags}`),
      `${packageName}: the real publish must keep its visibility wait`,
    );
  }
});

test("the rehearsal drops node_modules before the dry-run publishes", () => {
  // The publish job never runs `npm ci`: it downloads the verified tarballs
  // into a dependency-less checkout, which is exactly why the 0.98.6
  // `--workspace` repack died there (TS2688) while passing everywhere with
  // dev types. The rehearsal NEEDS node_modules to pack and smoke, then
  // removes it — so a reintroduced workspace repack fails the dry-run here
  // instead of passing with dev types and exploding at tag time.
  const rehearsal = REHEARSAL.jobs["rehearse-publish"];
  const drop = (rehearsal.steps ?? []).findIndex((step) =>
    String(step.run ?? "").includes("rm -rf node_modules"),
  );
  assert.ok(drop !== -1, "the rehearsal must drop node_modules after the smoke");
  const smokeIdx = (rehearsal.steps ?? []).findIndex(
    (step) => step.run === "npm run smoke:artifact -- --tarballs dist-tarballs",
  );
  const firstDryPublish = (rehearsal.steps ?? []).findIndex((step) =>
    String(step.run ?? "").includes("npm publish"),
  );
  assert.ok(smokeIdx !== -1 && smokeIdx < drop && drop < firstDryPublish);
});

test("the rehearsal carries no registry credentials", () => {
  const source = readFileSync(
    resolve(REPO_ROOT, ".github", "workflows", "publish-rehearsal.yml"),
    "utf8",
  );
  assert.equal(REHEARSAL.permissions?.["id-token"], undefined, "no trusted-publishing identity in the rehearsal");
  for (const needle of ["NODE_AUTH_TOKEN", "NPM_TOKEN", "registry-password", "id-token: write"]) {
    assert.ok(!source.includes(needle), `the rehearsal must not carry ${needle}`);
  }
  for (const [id, job] of Object.entries(REHEARSAL.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      assert.equal(step.if, undefined, `rehearsal step "${step.name ?? step.run ?? step.uses}" of ${id} sets if:`);
      assert.equal(
        step["continue-on-error"],
        undefined,
        `rehearsal step "${step.name ?? step.run ?? step.uses}" of ${id} sets continue-on-error`,
      );
    }
  }
});

test('rehearsal executes all six online dry-runs and propagates failures', () => {
  const lab = mkdtempSync(resolve(tmpdir(), 'rehearsal-execution-'));
  const bin = resolve(lab, 'bin'), calls = resolve(lab, 'calls.jsonl');
  mkdirSync(bin);
  mkdirSync(resolve(lab, 'dist-tarballs'));
  try {
    writeFileSync(resolve(bin, 'npm'), [
      '#!' + process.execPath,
      "const fs=require('node:fs'),args=process.argv.slice(2);",
      "if(args[0]==='view'){console.log(process.env.REHEARSAL_LATEST);process.exit(0);}",
      "if(args[0]!=='publish'||!args.includes('--dry-run')||args.includes('--offline')||args.includes('--cache'))process.exit(71);",
      "fs.appendFileSync(process.env.REHEARSAL_CALLS,JSON.stringify(args)+'\\n');",
      "process.exit(process.env.REHEARSAL_FAIL==='1'?37:0);",
    ].join('\n'), { mode: 0o700 });
    const version = '0.98.6-rehearsal.123.1';
    const manifest = [];
    for (const [name, prefix] of PACKAGES) {
      const base = resolve(lab, 'packages', name.slice('@sentropic/'.length));
      mkdirSync(base, { recursive: true });
      writeFileSync(resolve(base, 'package.json'), JSON.stringify({ version }));
      const file = prefix + version + '.tgz', bytes = Buffer.from('verified ' + name);
      writeFileSync(resolve(lab, 'dist-tarballs', file), bytes);
      manifest.push(createHash('sha256').update(bytes).digest('hex') + '  ' + file);
    }
    writeFileSync(resolve(lab, 'dist-tarballs/sha256sums.txt'), manifest.join('\n') + '\n');
    const steps = PACKAGES.map(([, prefix]) => publishStepFor(REHEARSAL.jobs['rehearse-publish'], prefix, 'rehearsal'));
    for (const latest of ['0.98.6', '99.0.0']) {
      writeFileSync(calls, '');
      for (const fail of ['0', '1']) for (const step of steps) {
        const script = resolve(lab, 'step.sh');
        writeFileSync(script, step.run);
        const run = spawnSync('bash', ['-e', '-o', 'pipefail', script], {
          cwd: lab, encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH,
            REHEARSAL_CALLS: calls, REHEARSAL_FAIL: fail, REHEARSAL_LATEST: latest },
        });
        assert.equal(run.status, fail === '1' ? 1 : 0, run.stdout + run.stderr);
      }
      const observed = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.equal(observed.length, 12, 'all six publishes execute on success and on failure');
      for (const args of observed) {
        assert.ok(args[1].startsWith('./dist-tarballs/'));
        assert.deepEqual(args.slice(2), ['--access', 'public', ...(args[1].includes('sentropic-focus-') || args[1].includes('sentropic-cli-') ? ['--provenance'] : []), '--tag', latest === '99.0.0' ? 'backfill' : 'rehearsal', '--dry-run']);
      }
    }
  } finally { rmSync(lab, { recursive: true, force: true }); }
});

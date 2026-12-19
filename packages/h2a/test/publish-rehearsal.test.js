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
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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

// C2a (sota-150 gate r2 §1 "C2 — companion coverage", r4 amendment): the host,
// rehearsal, Focus and smoke workflows run one reusable edit gate that decides
// in shell, with exact tests on env-passed values, whether a PR event qualifies
// (a base edit into exactly main, or an ambiguous edit targeting it). Every PR
// run is isolated at workflow entry (run-ID group, no cancellation, no job
// groups); push and dispatch keep their original groups.
const WORKFLOWS_DIR = resolve(REPO_ROOT, ".github", "workflows");
const readWorkflow = (file) => readFileSync(resolve(WORKFLOWS_DIR, file), "utf8");
const GATE_FILE = "pr-edit-gate.yml";
const COMPANIONS = {
  native: { file: "native-host-equipment.yml", on: ["pull_request"], mainOnly: true, jobs: ["edit-gate", "scoped-hosts"] },
  rehearsal: { file: "publish-rehearsal.yml", on: ["pull_request", "workflow_dispatch"], mainOnly: true, jobs: ["edit-gate", "rehearse-publish"], permissions: { contents: "read" } },
  focus: { file: "focus-dossier.yml", on: ["pull_request", "push"], mainOnly: false, jobs: ["edit-gate", "portable-focus"], permissions: { contents: "read" } },
  smoke: { file: "smoke.yml", on: ["pull_request", "push", "workflow_dispatch"], mainOnly: false, jobs: ["edit-gate", "build-candidate", "smoke-install"] },
};
const companionSources = () => ({
  ...Object.fromEntries(Object.entries(COMPANIONS).map(([key, spec]) => [key, readWorkflow(spec.file)])),
  gate: existsSync(resolve(WORKFLOWS_DIR, GATE_FILE)) ? readWorkflow(GATE_FILE) : "",
});
let gateSource = "";

// Minimal GitHub expression evaluator: quoted literals, github/needs/matrix/inputs
// lookups (missing → null), !, ==, !=, &&, ||, grouping, format() and always().
// Actions compares strings case-insensitively ('MAIN' == 'main'): `fold`
// models that by lowercasing every string operand; env values keep their case.
function gha(expr, ctx, { fold = true } = {}) {
  const low = (v) => (fold && typeof v === "string" ? v.toLowerCase() : v);
  const at = (path) => low(path.split(".").reduce((v, k) => (v != null && Object.hasOwn(v, k) ? v[k] : null), ctx));
  const format = (template, ...args) => String(template).replace(/\{(\d+)\}/g, (_, i) => String(args[i] ?? ""));
  const js = expr.split(/('(?:[^']|'')*')/).map((part, i) => (i % 2
    ? JSON.stringify(low(part.slice(1, -1).replaceAll("''", "'")))
    : part.replace(/\b(?:github|needs|matrix|inputs|runner)(?:\.[A-Za-z_][\w-]*)+/g, (path) => `at(${JSON.stringify(path)})`))).join("");
  assert.doesNotMatch(js.replace(/"(?:[^"\\]|\\.)*"/g, ""), /[^\s!=&|()a-z,.0-9]/i, `unsupported expression: ${expr}`);
  return new Function("at", "format", "always", `return (${js});`)(at, format, () => true);
}
function field(raw, ctx, opts) {
  if (typeof raw !== "string") return raw;
  const whole = /^\$\{\{([\s\S]*)\}\}$/.exec(raw.trim());
  if (whole && !whole[1].includes("${{")) return gha(whole[1], ctx, opts);
  return raw.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, inner) => String(gha(inner, ctx, opts) ?? ""));
}
// Hosted filter casing is a source-gap: model the worst case, a folded match, so
// a false trigger may run the gate but can never qualify.
const folded = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
function triggers(workflow, github) {
  if (!Object.hasOwn(workflow.on ?? {}, github.event_name)) return false;
  const trigger = workflow.on[github.event_name] ?? {};
  if (github.event_name === "push") return !trigger.branches || trigger.branches.includes(github.ref_name);
  if (github.event_name !== "pull_request") return true;
  const types = trigger.types ?? ["opened", "synchronize", "reopened"];
  return types.some((t) => folded(t, github.event.action))
    && (!trigger.branches || trigger.branches.some((b) => folded(b, github.event.pull_request.base.ref)));
}
// A job condition without a status function gets an implicit success().
function jobIf(job) {
  const expr = job.if === undefined ? "success()" : String(job.if).replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, "$1");
  return `\${{ ${/\b(always|success|failure|cancelled)\(\)/.test(expr) ? expr : `success() && (${expr})`} }}`;
}
// The caller job runs the reusable gate: its id'd bash steps run for real, with
// env values evaluated without case folding, exactly as the runner would. A
// non-zero exit fails the gate with no outputs (fail closed).
function runGate(job, ctx) {
  // An inline gate is replayed as if it were the reusable one; the shape check
  // runs after behavior.
  const called = job.uses ? YAML.parse(gateSource) : { jobs: { gate: job }, on: { workflow_call: { outputs: Object.fromEntries(Object.keys(job.outputs ?? {}).map((k) => [k, { value: "${{ jobs.gate.outputs." + k + " }}" }])) } } };
  const [inner] = Object.values(called.jobs);
  const inputs = Object.fromEntries(Object.entries(called.on.workflow_call.inputs ?? {}).map(([k, d]) => [k, job.with?.[k] ?? d.default]));
  const steps = {};
  const dir = mkdtempSync(resolve(tmpdir(), "c2a-gate-"));
  try {
    for (const step of inner.steps.filter((s) => s.id && s.run)) {
      const file = resolve(dir, `${step.id}.out`);
      writeFileSync(file, "");
      const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, String(field(v, { ...ctx, inputs }, { fold: false }) ?? "")]));
      const out = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { env: { PATH: process.env.PATH, ...env, GITHUB_OUTPUT: file }, encoding: "utf8" });
      if (out.status !== 0) return { ok: false, outputs: {} };
      steps[step.id] = Object.fromEntries(readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const resolveRef = (value, re, scope) => String(value).replace(re, (m, a, b) => scope[a]?.[b] ?? "");
  const jobOut = Object.fromEntries(Object.entries(inner.outputs ?? {}).map(([k, v]) => [k, resolveRef(v, /\$\{\{\s*steps\.([\w-]+)\.outputs\.([\w-]+)\s*\}\}/, steps)]));
  const jobsScope = Object.fromEntries(Object.keys(called.jobs).map((id) => [id, jobOut]));
  return { ok: true, outputs: Object.fromEntries(Object.entries(called.on.workflow_call.outputs ?? {}).map(([k, o]) => [k, resolveRef(o.value, /\$\{\{\s*jobs\.([\w-]+)\.outputs\.([\w-]+)\s*\}\}/, jobsScope)])) };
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
    const gate = runs && id === "edit-gate" ? runGate(job, ctx) : { ok: true, outputs: {} };
    ctx.needs[id] = { result: runs ? (gate.ok ? "success" : "failure") : "skipped", outputs: gate.outputs };
    if (override[id]) ctx.needs[id] = { ...ctx.needs[id], result: override[id] };
    if (runs) jobs.push(id);
  }
  return { jobs, ctx };
}
const scheduled = (workflow, github) => schedule(workflow, github).jobs;
function companionContext(workflow, { event = "pull_request", action = "opened", baseRef = "main", changes, ref, number = 1177, run_id = "50500000001" } = {}) {
  if (event !== "pull_request") {
    return { workflow: workflow.name, event_name: event, ref: ref ?? "refs/heads/main", ref_name: (ref ?? "refs/heads/main").replace(/^refs\/heads\//, ""), run_id, event: {} };
  }
  const payload = { action, pull_request: { number, base: { ref: baseRef }, head: { ref: "feat/example" } } };
  if (changes !== undefined) payload.changes = changes;
  return { workflow: workflow.name, event_name: event, ref: `refs/pull/${number}/merge`, ref_name: `${number}/merge`, run_id, event: payload };
}
// r4: concurrency lives at workflow entry only ([group, cancel], group
// lowercased since folding applies to it); no job may carry its own group.
function concurrencyOf(workflow, github) {
  for (const [id, job] of Object.entries(workflow.jobs)) assert.equal(job.concurrency, undefined, `${id}: no job-level group`);
  assert.ok(workflow.concurrency, "workflow-level concurrency");
  const ctx = { github };
  return [String(field(workflow.concurrency.group, ctx)).toLowerCase(), field(workflow.concurrency["cancel-in-progress"], ctx)];
}
// Every PR run gets its own run group without cancellation; smoke push and
// dispatch keep the original ref group with cancellation, the others their run group.
const expectedGroup = (key, github) => (github.event_name === "pull_request" || key !== "smoke"
  ? [`${github.workflow}-run-${github.run_id}`.toLowerCase(), false]
  : [`smoke-${github.ref}`.toLowerCase(), true]);
const assertGroups = (key, workflow, github, label) => assert.deepEqual(concurrencyOf(workflow, github), expectedGroup(key, github), `${label}: concurrency`);

const RETARGET = { base: { ref: { from: "feat/parent" }, sha: { from: "1".repeat(40) } } };
const QUALIFYING_PR = [
  ["opened", {}],
  ["synchronize", { action: "synchronize" }],
  ["reopened", { action: "reopened" }],
  ["retarget into main", { action: "edited", changes: RETARGET }],
  ["retarget + title into main", { action: "edited", changes: { ...RETARGET, title: { from: "old" } } }],
  ["retarget + body into main", { action: "edited", changes: { ...RETARGET, body: { from: "old" } } }],
  ["MAIN → main plus title", { action: "edited", changes: { base: { ref: { from: "MAIN" } }, title: { from: "old" } } }],
  ["ambiguous edit (no changes)", { action: "edited" }],
  ["ambiguous edit (empty changes)", { action: "edited", changes: {} }],
  ["ambiguous edit (unknown key)", { action: "edited", changes: { unknown_field: { from: "x" } } }],
  ["null base + unknown key into main", { action: "edited", changes: { base: null, unknown_field: { from: "x" } } }],
];
const NONQUALIFYING_EDITS = [
  ["title-only into main", { action: "edited", changes: { title: { from: "old" } } }],
  ["body-only into main", { action: "edited", changes: { body: { from: null } } }],
  ["title+body into main", { action: "edited", changes: { title: { from: "a" }, body: { from: "b" } } }],
  // r4c: a non-null title or body with base absent or null is META; unrelated keys are ignored.
  ["title + unknown key into main", { action: "edited", changes: { title: { from: "old" }, unknown_field: { from: "x" } } }],
  ["null base + body into main", { action: "edited", changes: { base: null, body: { from: "old" } } }],
  ["retarget between feature branches", { action: "edited", baseRef: "feat/other", changes: RETARGET }],
  ["edited away from main", { action: "edited", baseRef: "feat/other", changes: { base: { ref: { from: "main" } } } }],
  ["ambiguous edit targeting a feature branch", { action: "edited", baseRef: "feat/other" }],
  // Expressions would fold MAIN and Main onto main; the base test must be exact.
  ["retarget into MAIN (distinct base, case only)", { action: "edited", baseRef: "MAIN", changes: RETARGET }],
  ["ambiguous edit targeting MAIN", { action: "edited", baseRef: "MAIN" }],
  ["retarget into Main", { action: "edited", baseRef: "Main", changes: RETARGET }],
  ["ambiguous edit targeting Main", { action: "edited", baseRef: "Main" }],
];
// On a PR the gate fails closed: an unknown action (GitHub sends lowercase
// literals, so EDITED is unknown) or a missing identity fails it, nothing runs.
const FAIL_CLOSED = [
  ["EDITED retarget", { action: "EDITED", changes: RETARGET }],
  ["EDITED ambiguous", { action: "EDITED" }],
  ["missing base ref", { baseRef: "" }],
  ["missing PR number", { number: null }],
];

function assertGateShape(sources) {
  const gate = YAML.parse(sources.gate || "{}") ?? {};
  assert.deepEqual(Object.keys(gate.on ?? {}), ["workflow_call"], "gate: reusable only");
  const inner = Object.values(gate.jobs ?? {});
  assert.equal(inner.length, 1, "gate: one classifier job");
  assert.equal(inner[0]["timeout-minutes"], 2, "gate: two-minute timeout");
  assert.deepEqual(inner[0].permissions, {}, "gate: no permissions");
  assert.ok(inner[0].steps.every((s) => s.uses === undefined), "gate: no checkout or action");
  assert.ok(inner[0].steps.every((s) => !String(s.run ?? "").includes("${{")), "gate: no payload spliced into shell");
  for (const [key, spec] of Object.entries(COMPANIONS)) {
    const caller = YAML.parse(sources[key]).jobs["edit-gate"] ?? {};
    assert.deepEqual(caller.permissions, {}, `${key}: gate caller has no permissions`);
    assert.deepEqual(caller.with ?? {}, spec.mainOnly ? { "main-only": true } : {}, `${key}: exact main enforcement`);
  }
}

function assertCompanionContract(sources) {
  gateSource = sources.gate;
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
      assertGroups(key, workflow, github, `${key} ${label}: isolated`);
    }
    for (const [label, opts] of NONQUALIFYING_EDITS) {
      const github = companionContext(workflow, opts);
      if (!triggers(workflow, github)) {
        assert.ok(spec.mainOnly && opts.baseRef, `${key} ${label}: must trigger`);
        continue;
      }
      assert.deepEqual(scheduled(workflow, github), ["edit-gate"], `${key} ${label}: no qualification`);
      assertGroups(key, workflow, github, `${key} ${label}: isolated`);
      const { ctx } = schedule(workflow, github);
      const needs = Object.fromEntries(Object.entries(ctx.needs).map(([name, n]) => [name, { ...n, result: "success" }]));
      for (const [id, job] of Object.entries(workflow.jobs)) {
        if (id === "edit-gate") continue;
        assert.equal(Boolean(field(jobIf(job).replace(/success\(\)/g, "true"), { github, needs })), false, `${key} ${label}: ${id} must guard itself`);
      }
    }
    for (const [label, opts] of FAIL_CLOSED) {
      const github = companionContext(workflow, opts);
      if (!triggers(workflow, github)) continue;
      const { jobs, ctx } = schedule(workflow, github);
      assert.equal(ctx.needs["edit-gate"].result, "failure", `${key} ${label}: gate fails closed`);
      assert.deepEqual(jobs, ["edit-gate"], `${key} ${label}: only the gate runs`);
    }
    // A failed gate that already wrote run=true still blocks every consumer.
    const opened = companionContext(workflow, {});
    assert.deepEqual(schedule(workflow, opened, { "edit-gate": "failure" }).jobs, ["edit-gate"], `${key}: consumers require gate success`);
    assert.equal(triggers(workflow, companionContext(workflow, { baseRef: "feat/other" })), !spec.mainOnly, `${key}: PR target filter`);
    for (const baseRef of ["feat/other", "MAIN"]) {
      const github = companionContext(workflow, { baseRef });
      if (!triggers(workflow, github)) continue;
      assert.deepEqual(scheduled(workflow, github), spec.mainOnly ? ["edit-gate"] : spec.jobs, `${key} opened into ${baseRef}: ${spec.mainOnly ? "exact main" : "keeps non-edit PR targets"}`);
      assertGroups(key, workflow, github, `${key} opened into ${baseRef}`);
    }
  }
  const focus = YAML.parse(sources.focus);
  const focusPush = companionContext(focus, { event: "push" });
  assert.deepEqual(scheduled(focus, focusPush), ["edit-gate", "portable-focus"]);
  assertGroups("focus", focus, focusPush, "focus push");
  const rehearsal = YAML.parse(sources.rehearsal);
  const dispatch = companionContext(rehearsal, { event: "workflow_dispatch" });
  assert.deepEqual(scheduled(rehearsal, dispatch), ["edit-gate", "rehearse-publish"]);
  assertGroups("rehearsal", rehearsal, dispatch, "rehearsal dispatch");
  const smoke = YAML.parse(sources.smoke);
  for (const event of ["push", "workflow_dispatch"]) {
    const github = companionContext(smoke, { event });
    assert.deepEqual(scheduled(smoke, github), ["edit-gate", "smoke-install"], `smoke ${event}: published smoke only`);
    assertGroups("smoke", smoke, github, `smoke ${event}`);
  }
  const download = smoke.jobs["smoke-install"].steps.filter((step) => String(step.uses ?? "").startsWith("actions/download-artifact"));
  assert.deepEqual(download.map((step) => step.if), ["github.event_name == 'pull_request'"], "PR-only candidate download");
  assert.ok(smoke.jobs["build-candidate"].steps.some((step) => String(step.run ?? "").includes("pack-candidate.mjs")));
  assertSmokeInstalls(smoke);
  for (const key of ["focus", "smoke"]) assertSupersession(key, YAML.parse(sources[key]));
  assertGateShape(sources);
}

// r4 "newest qualifying event wins", replayed offline (hosted replay remains a
// source-gap). Evidence is a set of records, one gate record (the classifier
// job) and one check record (the consumer checks) per run attempt, each bound to
// its run ID, attempt, base SHA, head H and merge M, keyed `kind:run_id#attempt`.
// A replay step is [event, phase, status?, attempt?]. On `enter` a run starts
// waiting in its workflow group: a cancelling group drops its running and
// pending runs, a non-cancelling one evicts its pending run. `gate` completes
// the classifier with its own status (and the shell's run output); `start`
// and `done` move the checks (pending → running → success or failure) and
// `done` releases the group.
const evidenceKey = (kind, runId, attempt) => `${kind}:${runId}#${attempt}`;
const record = (ev, kind, status, extra = {}) => ({ kind, run_id: ev.run_id, attempt: ev.attempt ?? 1, base: ev.base, head: ev.H, merge: ev.M, status, ...extra });
const evidenceOf = (records) => new Map(records.map((r) => [evidenceKey(r.kind, r.run_id, r.attempt), r]));
// Green gate and check records for each event's latest attempt; the gate
// record carries the run output the real shell emits for that payload.
const green = (workflow, ...evs) => evidenceOf(evs.flatMap((ev) => [
  record(ev, "gate", "success", { run: cleanGate(workflow, ev).outputs.run }),
  record(ev, "check", "success"),
]));
const amend = (evidence, kind, ev, patch) => {
  const out = new Map(evidence);
  const key = evidenceKey(kind, ev.run_id, ev.attempt ?? 1);
  if (patch === null) out.delete(key);
  else out.set(key, { ...out.get(key), ...patch });
  return out;
};
function replay(workflow, events, steps) {
  const groups = new Map();
  const lost = [];
  const evidence = new Map();
  for (const [name, phase, status, attempt = 1] of steps) {
    const ev = { ...events[name], attempt };
    const run = `${ev.run_id}#${attempt}`;
    if (phase === "enter") {
      const [group, cancel] = concurrencyOf(workflow, companionContext(workflow, { ...ev.opts, run_id: ev.run_id }));
      const g = groups.get(group) ?? { running: null, pending: null };
      if (cancel) { lost.push(...[g.running, g.pending].filter(Boolean)); g.running = run; g.pending = null; }
      else if (!g.running) g.running = run;
      else { if (g.pending) lost.push(g.pending); g.pending = run; }
      groups.set(group, g);
      evidence.set(evidenceKey("gate", ev.run_id, attempt), record(ev, "gate", "pending"));
      evidence.set(evidenceKey("check", ev.run_id, attempt), record(ev, "check", "pending"));
    }
    if (phase === "gate") {
      const run = status === "success" ? { run: cleanGate(workflow, ev).outputs.run } : {};
      evidence.set(evidenceKey("gate", ev.run_id, attempt), record(ev, "gate", status, run));
    }
    if (phase === "start") evidence.set(evidenceKey("check", ev.run_id, attempt), record(ev, "check", "running"));
    if (phase === "done") {
      for (const g of groups.values()) if (g.running === run) { g.running = g.pending; g.pending = null; }
      evidence.set(evidenceKey("check", ev.run_id, attempt), record(ev, "check", status));
    }
  }
  return { groups, lost, evidence };
}
// The r2 conductor over PR history, as ruled for C2a. Ordering comes first:
// every event needs a positive integer run number, strictly increasing in
// history order, or landing holds. Selection replays the events in source
// order through the extracted pr-edit-gate.yml shell, with the caller inputs
// and YAML-derived env, on clean payloads, before any evidence or injected
// failure is read: a base other than exactly main clears; on main only an
// explicit green `run=false` keeps the winner, and anything else (green
// `run=true`, a classifier error, or a missing or invalid run output) selects
// that event, so a broken classifier blocks. Then the selected event's own
// evidence is required for the latest attempt the history names (`attempt`,
// default 1): a successful gate record with run=true and a successful check
// record, both bound to that run ID, attempt, base, head H and merge M.
// Missing, pending, failed or stale evidence blocks; it never falls back to an
// older green event, and the attempt is never inferred from the records.
const cleanGate = (workflow, ev) => schedule(workflow, companionContext(workflow, { ...ev.opts, run_id: ev.run_id })).ctx.needs["edit-gate"];
function conduct(workflow, history, evidence) {
  let win = null;
  const ordered = (n) => Number.isSafeInteger(n) && n > 0;
  for (const [i, ev] of history.entries()) {
    if (!ordered(ev.run_number) || (i && history[i - 1].run_number >= ev.run_number)) return "hold";
  }
  for (const ev of history) {
    if ((ev.opts.baseRef ?? "main") !== "main") { win = null; continue; }
    const gate = cleanGate(workflow, ev);
    if (!(gate.result === "success" && gate.outputs.run === "false")) win = ev;
  }
  if (!win) return null;
  const gate = cleanGate(workflow, win);
  if (gate.result !== "success" || gate.outputs.run !== "true") return "blocked";
  const attempt = win.attempt ?? 1;
  if (!ordered(attempt)) return "blocked";
  const bound = (kind) => {
    const r = evidence.get(evidenceKey(kind, win.run_id, attempt));
    return r && r.kind === kind && r.run_id === win.run_id && r.attempt === attempt && r.base === win.base && r.head === win.H && r.merge === win.M ? r : null;
  };
  const [g, c] = [bound("gate"), bound("check")];
  if (g?.status !== "success" || g.run !== "true" || c?.status !== "success") return "blocked";
  return { run_id: win.run_id, attempt, base: win.base, H: win.H, M: win.M };
}
// Negative control: a conductor that falls back to an older green event.
function staleFallback(workflow, history, evidence) {
  const verdict = conduct(workflow, history, evidence);
  const old = history.find((ev) => evidence.get(evidenceKey("check", ev.run_id, 1))?.status === "success");
  return verdict === "blocked" && old ? { run_id: old.run_id, attempt: 1, base: old.base, H: old.H, M: old.M } : verdict;
}
// Runs `fn` with a mutated extracted classifier (gateSource), then restores it.
function withGate(mutate, fn) {
  const clean = gateSource;
  gateSource = mutate(clean);
  assert.notEqual(gateSource, clean, "the classifier mutation applies");
  try { return fn(); } finally { gateSource = clean; }
}
function assertSupersession(key, workflow, decide = conduct) {
  // Feature-base open (A, base SHA X1, merge M1), then a retarget into main at
  // unchanged H (B, base SHA X2, merge M2).
  const H = "a".repeat(40);
  const A = { run_id: "101", run_number: 11, base: "d".repeat(40), H, M: "1".repeat(40), opts: { baseRef: "feat/parent" } };
  const B = { run_id: "102", run_number: 12, base: "e".repeat(40), H, M: "2".repeat(40), opts: { action: "edited", changes: RETARGET } };
  const C = { run_id: "103", run_number: 13, base: "e".repeat(40), H, M: "3".repeat(40), opts: { action: "edited", changes: { title: { from: "old" } } } };
  const events = { A, B, C };
  const bind = (ev, attempt = 1) => ({ run_id: ev.run_id, attempt, base: ev.base, H: ev.H, M: ev.M });
  // r4c: after a green open into main, a title + unknown_field edit runs the
  // gate green with run=false, starts no consumer and keeps the same winner.
  const P = { run_id: "301", run_number: 31, base: "e".repeat(40), H, M: "7".repeat(40), opts: {} };
  const T = { run_id: "302", run_number: 32, base: "e".repeat(40), H, M: "8".repeat(40), opts: { action: "edited", changes: { title: { from: "old" }, unknown_field: { from: "x" } } } };
  const tGithub = companionContext(workflow, { ...T.opts, run_id: T.run_id });
  const tGate = schedule(workflow, tGithub).ctx.needs["edit-gate"];
  assert.deepEqual([tGate.result, tGate.outputs.run, scheduled(workflow, tGithub)], ["success", "false", ["edit-gate"]], `${key} r4c: title + unknown_field is a green no-run gate`);
  const pt = green(workflow, P, T);
  assert.deepEqual(decide(workflow, [P, T], pt), decide(workflow, [P], pt), `${key} r4c: title + unknown_field keeps the prior winner`);
  const WIN = bind(B);
  const start = [["A", "enter"], ["A", "start"], ["B", "enter"]];
  // The old gate completes late, with the retarget pending, then running; the
  // gate and the checks of each run complete as separate records.
  for (const [label, prefix] of [["pending", start], ["running", [...start, ["B", "start"]]]]) {
    const late = [...prefix, ["A", "gate", "success"], ["A", "done", "success"]];
    const r = replay(workflow, events, late);
    assert.equal(r.groups.size, 2, `${key} ${label}: distinct groups per PR run`);
    assert.deepEqual(r.lost, [], `${key} ${label}: no eviction or cancellation`);
    assert.equal(decide(workflow, [A, B], r.evidence), "blocked", `${key} ${label}: a late green old gate cannot land M1`);
    assert.equal(decide(workflow, [A, B], green(workflow, A)), "blocked", `${key} ${label}: missing evidence blocks`);
    const bGate = [...late, ["B", "gate", "success"]];
    assert.equal(decide(workflow, [A, B], replay(workflow, events, bGate).evidence), "blocked", `${key} ${label}: a green gate without finished checks blocks`);
    assert.equal(decide(workflow, [A, B], replay(workflow, events, [...bGate, ["B", "start"], ["B", "done", "failure"]]).evidence), "blocked", `${key} ${label}: failed checks block`);
    assert.equal(decide(workflow, [A, B], replay(workflow, events, [...late, ["B", "gate", "failure"], ["B", "start"], ["B", "done", "success"]]).evidence), "blocked", `${key} ${label}: a failed gate record blocks`);
    assert.equal(decide(workflow, [A, B], replay(workflow, events, [...late, ["B", "start"], ["B", "done", "success"]]).evidence), "blocked", `${key} ${label}: a pending gate record blocks`);
    const greenSteps = [...bGate, ["B", "start"], ["B", "done", "success"]];
    const ok = replay(workflow, events, greenSteps).evidence;
    assert.deepEqual(decide(workflow, [A, B], ok), WIN, `${key} ${label}: only M2 is eligible`);
    // Evidence bound to another base, head or merge is stale and blocks.
    for (const kind of ["gate", "check"]) {
      for (const [field, value] of [["base", A.base], ["head", "f".repeat(40)], ["merge", A.M]]) {
        assert.equal(decide(workflow, [A, B], amend(ok, kind, B, { [field]: value })), "blocked", `${key} ${label}: a ${kind} record with a stale ${field} blocks`);
      }
      assert.equal(decide(workflow, [A, B], amend(ok, kind, B, null)), "blocked", `${key} ${label}: a missing ${kind} record blocks`);
    }
    // The history names attempt 2 of B: attempt 1 evidence never stands in.
    const B2 = { ...B, attempt: 2 };
    assert.equal(decide(workflow, [A, B2], ok), "blocked", `${key} ${label}: no record for the latest attempt blocks`);
    const retryB = [...greenSteps, ["B", "enter", undefined, 2], ["B", "gate", "success", 2], ["B", "start", undefined, 2]];
    assert.equal(decide(workflow, [A, B2], replay(workflow, events, retryB).evidence), "blocked", `${key} ${label}: green attempt 1 checks cannot stand for running attempt 2`);
    const retriedB = replay(workflow, events, [...retryB, ["B", "done", "success", 2]]).evidence;
    assert.deepEqual(decide(workflow, [A, B2], retriedB), bind(B, 2), `${key} ${label}: a green latest attempt rebinds the attempt`);
    assert.equal(decide(workflow, [A, B2], amend(retriedB, "gate", B2, null)), "blocked", `${key} ${label}: green checks with only an older attempt's gate block`);
    assert.equal(decide(workflow, [A, B2], amend(retriedB, "check", B2, null)), "blocked", `${key} ${label}: a green gate with only an older attempt's checks blocks`);
    assert.equal(decide(workflow, [A, B2], amend(retriedB, "gate", B2, { attempt: 1 })), "blocked", `${key} ${label}: a gate record from the wrong attempt blocks`);
    // The old run retries and completes late: no eviction, M2 stays bound.
    const retried = replay(workflow, events, [...greenSteps, ["A", "enter", undefined, 2], ["A", "start", undefined, 2], ["A", "gate", "success", 2], ["A", "done", "success", 2]]);
    assert.deepEqual([retried.groups.size, retried.lost], [2, []], `${key} ${label}: retrying the old run evicts nothing`);
    assert.deepEqual(decide(workflow, [{ ...A, attempt: 2 }, B], retried.evidence), WIN, `${key} ${label}: a retry cannot replace M2`);
    const meta = replay(workflow, events, [...greenSteps, ["C", "enter"], ["C", "gate", "success"], ["C", "start"], ["C", "done", "success"]]);
    assert.deepEqual(decide(workflow, [A, B, C], meta.evidence), WIN, `${key} ${label}: META leaves the winner`);
    const away = { run_id: "104", run_number: 14, base: "c".repeat(40), H, M: "4".repeat(40), opts: { action: "edited", baseRef: "feat/other", changes: { base: { ref: { from: "main" } } } } };
    assert.equal(decide(workflow, [A, B, away], retried.evidence), null, `${key} ${label}: editing away clears eligibility`);
    assert.equal(decide(workflow, [A, { ...B, run_number: 10 }], retried.evidence), "hold", `${key} ${label}: run numbers against event order hold`);
  }
  // An older eligible green open into main (O, merge M5), then a newest
  // qualifying ambiguous edit on main at unchanged H (E, merge M6) whose own
  // classifier fails, is pending or left no evidence: landing holds, never O.
  const O = { run_id: "201", run_number: 21, base: "e".repeat(40), H, M: "5".repeat(40), opts: {} };
  const E = { run_id: "202", run_number: 22, base: "e".repeat(40), H, M: "6".repeat(40), opts: { action: "edited" } };
  const both = green(workflow, O, E);
  assert.deepEqual(decide(workflow, [O], both), bind(O), `${key}: the older open is eligible alone`);
  for (const [classifier, patch] of [["failure", { status: "failure", run: undefined }], ["pending", { status: "pending", run: undefined }], ["missing", null]]) {
    assert.equal(decide(workflow, [O, E], amend(both, "gate", E, patch)), "blocked", `${key}: a ${classifier} classifier on the newest event cannot fall back to M5`);
    assert.equal(decide(workflow, [O, E], amend(amend(both, "gate", E, patch), "check", E, null)), "blocked", `${key}: a ${classifier} classifier without checks cannot fall back to M5`);
  }
  assert.deepEqual(decide(workflow, [O, E], both), bind(E), `${key}: a green newest edit binds M6`);
  assert.equal(decide(workflow, [O, E], amend(both, "check", E, { status: "failure" })), "blocked", `${key}: failed checks on the newest edit block`);
  // A failing fail-closed action on main (EDITED) is still the newest event.
  assert.equal(decide(workflow, [O, { ...E, opts: { action: "EDITED" } }], both), "blocked", `${key}: a fail-closed gate on the newest event blocks`);
  // Ordering evidence is required: a missing or invalid run number holds.
  for (const run_number of [undefined, null, "22", 0, 22.5]) {
    assert.equal(decide(workflow, [O, { ...E, run_number }], both), "hold", `${key}: run number ${String(run_number)} on the newest event holds`);
    assert.equal(decide(workflow, [{ ...O, run_number }], both), "hold", `${key}: run number ${String(run_number)} on a lone event holds`);
  }
  // A classifier that exits 0 without a valid run output never keeps a winner.
  const runLine = /echo "run=\$run" >> "\$GITHUB_OUTPUT"/;
  for (const [label, line] of [["no run output", ""], ["an invalid run output", 'echo "run=maybe" >> "$GITHUB_OUTPUT"'], ["an empty run output", 'echo "run=" >> "$GITHUB_OUTPUT"']]) {
    withGate((src) => src.replace(runLine, line), () => {
      assert.equal(decide(workflow, [O, E], both), "blocked", `${key}: ${label} on the newest event blocks, never M5`);
      assert.equal(decide(workflow, [O, { ...E, opts: { action: "edited", changes: { title: { from: "old" } } } }], both), "blocked", `${key}: ${label} on a META edit blocks, never M5`);
    });
  }
  // Explicit r4 expectations on the extracted shell, after the green open P:
  // a qualifying event on main runs and is selected, a META edit on main is a
  // green no-run gate that keeps P, leaving main clears, a fail-closed gate blocks.
  const PWIN = bind(P);
  const expect = (label, opts, gate, verdict) => {
    const ev = { ...T, opts };
    const g = cleanGate(workflow, ev);
    assert.deepEqual([g.result, g.outputs.run], gate, `${key} ${label}: gate`);
    assert.deepEqual(decide(workflow, [P, ev], green(workflow, P, ev)), verdict, `${key} ${label}: selection`);
  };
  for (const [label, opts] of QUALIFYING_PR) expect(label, opts, ["success", "true"], bind(T));
  for (const [label, opts] of NONQUALIFYING_EDITS) {
    if ((opts.baseRef ?? "main") === "main") expect(label, opts, ["success", "false"], PWIN);
    else assert.equal(decide(workflow, [P, { ...T, opts }], pt), null, `${key} ${label}: leaving main clears`);
  }
  for (const [label, opts] of FAIL_CLOSED.slice(0, 2)) expect(label, opts, ["failure", undefined], "blocked");
}

// C2a review: scheduling smoke-install is not evidence of smoke. A qualifying PR
// must install its own run's candidate, push and dispatch the published package,
// every event must drive the installed CLI, and a failed candidate must fail.
const CANDIDATES = ["track", "h2a-runtime", "h2a", "h2a-cli", "focus"];
function runStep(step, cwd, bin, env = {}) {
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { cwd, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, NPM_LOG: resolve(cwd, "npm.log"), ...env } });
}
function assertSmokeInstalls(smoke) {
  const steps = smoke.jobs["smoke-install"].steps;
  const find = (cond, label) => { const i = steps.findIndex(cond); assert.ok(i >= 0, `smoke-install: ${label}`); return i; };
  // Commented-out commands never count: match the effective script only.
  const live = (s) => effectiveScript(s.run ?? "").join("\n");
  const runs = (i) => live(steps[i]);
  const download = find((s) => String(s.uses ?? "").startsWith("actions/download-artifact"), "candidate download");
  const prInstall = find((s) => s.if === "github.event_name == 'pull_request'" && /npm i(nstall)? -g/.test(live(s)), "PR candidate install");
  const published = find((s) => s.if === "github.event_name != 'pull_request'" && /npm i(nstall)? -g @sentropic\/h2a@latest/.test(live(s)), "published install");
  const verbs = find((s) => s.if === undefined && /\bh2a version\b/.test(live(s)), "CLI verbs on every event");
  assert.ok(download < prInstall && prInstall < verbs && published < verbs, "install before the CLI checks");
  for (const verb of ["h2a --help", "h2a --version", "h2a hosts", "h2a mcp-tools", "h2a init", "h2a register", "h2a discover", "h2a host setup", "h2a doctor"]) {
    assert.ok(runs(verbs).includes(verb), `CLI checks run ${verb}`);
  }
  assert.match(runs(published), /\bh2a --help\b/, "published binary runs");
  // The artifact lands in a dedicated directory outside the checkout, and the
  // install reads only that directory.
  const dirExpr = steps[download].with?.path;
  assert.match(String(dirExpr), /^\$\{\{ runner\.temp \}\}\/[\w-]+$/, "candidate downloads outside the checkout");
  assert.equal(steps[prInstall].env?.CANDIDATE_DIR, dirExpr, "install reads the download directory");
  // Execute the PR install step against a fixture candidate directory, with
  // decoy tarballs in the checkout.
  const lab = mkdtempSync(resolve(tmpdir(), "c2a-smoke-"));
  try {
    const bin = resolve(lab, "bin");
    const work = resolve(lab, "work");
    const candidate = String(field(dirExpr, { runner: { temp: resolve(lab, "runner-temp") } }, { fold: false }));
    const env = { CANDIDATE_DIR: candidate };
    mkdirSync(bin);
    mkdirSync(resolve(work, "dist-tarballs"), { recursive: true });
    mkdirSync(candidate, { recursive: true });
    writeFileSync(resolve(bin, "npm"), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$NPM_LOG"\n', { mode: 0o755 });
    writeFileSync(resolve(bin, "h2a"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    for (const name of [...CANDIDATES, "cli"]) {
      writeFileSync(resolve(candidate, `sentropic-${name}-0.98.13-rc.9.tgz`), "");
      writeFileSync(resolve(work, "dist-tarballs", `sentropic-${name}-0.0.1-decoy.tgz`), "");
    }
    writeFileSync(resolve(work, "sentropic-h2a-0.0.2-decoy.tgz"), "");
    const ok = runStep(steps[prInstall], work, bin, env);
    assert.equal(ok.status, 0, `PR install: ${ok.stderr}`);
    const args = readFileSync(resolve(work, "npm.log"), "utf8").trim().split("\n");
    assert.deepEqual(args, ["i", "-g", ...CANDIDATES.map((name) => resolve(candidate, `sentropic-${name}-0.98.13-rc.9.tgz`))], "one transaction over this run's candidate only");
    rmSync(resolve(work, "npm.log"));
    // Ambiguity: two matches for one package fail before npm runs.
    writeFileSync(resolve(candidate, "sentropic-h2a-0.98.12.tgz"), "");
    assert.notEqual(runStep(steps[prInstall], work, bin, env).status, 0, "a duplicate candidate fails the install");
    assert.throws(() => readFileSync(resolve(work, "npm.log")), "nothing installed from an ambiguous candidate");
    rmSync(resolve(candidate, "sentropic-h2a-0.98.12.tgz"));
    rmSync(resolve(candidate, "sentropic-h2a-cli-0.98.13-rc.9.tgz"));
    assert.notEqual(runStep(steps[prInstall], work, bin, env).status, 0, "a missing candidate fails the install");
    assert.throws(() => readFileSync(resolve(work, "npm.log")), "nothing installed without the full candidate");
  } finally { rmSync(lab, { recursive: true, force: true }); }
  // A failed candidate build still schedules smoke-install, which then fails.
  const stepIf = (step, ctx) => step.if !== undefined && Boolean(field(`\${{ ${step.if} }}`, ctx));
  const failing = (ctx) => steps.filter((s) => stepIf(s, ctx) && /^exit 1\s*$/m.test(s.run ?? ""));
  const pr = companionContext(smoke, {});
  const broken = schedule(smoke, pr, { "build-candidate": "failure" });
  assert.ok(broken.jobs.includes("smoke-install"), "a failed candidate cannot skip the consumer to green");
  assert.equal(failing(broken.ctx).length, 1, "a failed candidate fails smoke-install");
  assert.equal(failing(schedule(smoke, pr).ctx).length, 0, "a built candidate does not fail");
  assert.equal(failing(schedule(smoke, companionContext(smoke, { event: "push" })).ctx).length, 0, "push does not fail");
}

test("C2a: companion workflows qualify base edits into exactly main through one fail-closed gate and isolate every PR run at entry", () => {
  assertCompanionContract(companionSources());
  const scanner = YAML.parse(readWorkflow("no-coauthor-trailer.yml"));
  assert.ok(scanner.on.pull_request.types.includes("edited"), "metadata scanning keeps every edit");
});

test("C2a negative controls reject folded bases, open gates, shared or job-level groups and unguarded smoke", () => {
  const sources = companionSources();
  const GUARD = "needs.edit-gate.result == 'success' && needs.edit-gate.outputs.run == 'true'";
  const RUN_GROUP = "group: ${{ github.workflow }}-run-${{ github.run_id }}";
  const mutations = [
    ["native drops edited", "native", (src) => src.replace("types: [opened, synchronize, reopened, edited]", "types: [opened, synchronize, reopened]")],
    ["native stops enforcing exact main", "native", (src) => src.replace(/\n {4}with:\n {6}main-only: true/, "")],
    ["rehearsal PR run shares the PR group", "rehearsal", (src) => src.replace(RUN_GROUP, "group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id) }}")],
    ["focus PR run cancels", "focus", (src) => src.replace("cancel-in-progress: false", "cancel-in-progress: ${{ github.event_name == 'pull_request' }}")],
    ["focus PR runs share a group (pending eviction)", "focus", (src) => src.replace(RUN_GROUP, "group: ${{ github.workflow }}-pr-${{ github.event.pull_request.number }}")],
    ["focus reintroduces a job group", "focus", (src) => src.replace("    runs-on: ubuntu-latest\n", "    concurrency:\n      group: focus-${{ github.run_id }}\n    runs-on: ubuntu-latest\n")],
    ["focus decides in an expression again", "focus", (src) => src.replace(`if: ${GUARD}`, "if: github.event.action != 'edited' || github.event.pull_request.base.ref == 'main'")],
    ["gate qualifies edits off main", "gate", (src) => src.replace('edited) [ "$BASE" = main ] && ', "edited) ")],
    ["gate folds case", "gate", (src) => src.replace('edited) [ "$BASE" = main ]', 'edited) [ "${BASE,,}" = main ]')],
    ["gate ignores main-only", "gate", (src) => src.replace(/\n.*"\$MAIN_ONLY" = true.*/, "")],
    ["gate drops retarget+metadata qualification", "gate", (src) => src.replace('[ "$HAS_BASE" = true ] || ', "")],
    ["gate schedules a metadata-only edit", "gate", (src) => src.replace('[ "$HAS_META" != true ]', "true")],
    ["gate tolerates unknown actions", "gate", (src) => src.replace(/\*\) echo "::error::unknown[^\n]*/, "*) ;;")],
    ["gate tolerates a missing identity", "gate", (src) => src.replace('[ -n "$PR" ] && [ -n "$BASE" ] || ', "true || ")],
    ["gate checks out", "gate", (src) => src.replace("      - id: gate\n", "      - uses: actions/checkout@v4\n      - id: gate\n")],
    ["gate splices the payload into shell", "gate", (src) => src.replace("if [ \"$EVENT\" = pull_request ]", "if [ \"${{ github.event_name }}\" = pull_request ]")],
    ["smoke-install ignores gate success", "smoke", (src) => src.replace(`if: always() && ${GUARD}`, "if: always() && needs.edit-gate.outputs.run == 'true'")],
    ["smoke-install loses its guard", "smoke", (src) => src.replace(`if: always() && ${GUARD}`, "if: always()")],
    ["smoke push loses ref-group cancellation", "smoke", (src) => src.replace("cancel-in-progress: ${{ github.event_name != 'pull_request' }}", "cancel-in-progress: false")],
    ["smoke PR joins the ref group", "smoke", (src) => src.replace("github.event_name == 'pull_request' && format('{0}-run-{1}', github.workflow, github.run_id) || ", "")],
    ["smoke drops published push smoke", "smoke", (src) => src.replace("npm i -g @sentropic/h2a@latest", "true")],
    ["smoke comments out the published install", "smoke", (src) => src.replace("          npm i -g @sentropic/h2a@latest", "          # npm i -g @sentropic/h2a@latest")],
    ["smoke comments out a CLI verb", "smoke", (src) => src.replace("          h2a doctor --root", "          # h2a doctor --root")],
    ["smoke drops the candidate install", "smoke", (src) => src.replace('npm i -g "${tarballs[@]}"', "true")],
    ["smoke tolerates a missing candidate tarball", "smoke", (src) => src.replace('[ "${#found[@]}" -ne 1 ] || ', "")],
    ["smoke installs from the checkout", "smoke", (src) => src.replace("path: ${{ runner.temp }}/smoke-candidate", "path: dist-tarballs")],
    ["smoke installs the first of several matches", "smoke", (src) => src.replace('if [ "${#found[@]}" -ne 1 ] ||', 'if [ "${#found[@]}" -lt 1 ] ||')],
    ["smoke installs every candidate tarball", "smoke", (src) => src.replace("for name in track h2a-runtime h2a h2a-cli focus; do", "for name in track h2a-runtime h2a h2a-cli focus cli; do")],
    ["smoke drops the CLI checks", "smoke", (src) => src.replace(/\n {6}- name: CLI verbs exit 0[\s\S]*$/, "\n")],
    ["smoke skips the consumer on a failed candidate", "smoke", (src) => src.replace(`if: always() && ${GUARD}`, `if: always() && ${GUARD} && (needs.build-candidate.result == 'success' || github.event_name != 'pull_request')`)],
    ["smoke passes on a failed candidate", "smoke", (src) => src.replace(/\n {6}- name: A failed or missing PR candidate[\s\S]*?exit 1\n/, "\n")],
  ];
  gateSource = sources.gate;
  for (const key of ["focus", "smoke"]) {
    assert.throws(() => assertSupersession(key, YAML.parse(sources[key]), staleFallback), /a late green old gate cannot land M1/, `negative control "${key} stale-evidence fallback" must fail`);
    const shared = sources[key].replace("${{ github.workflow }}-run-${{ github.run_id }}", "${{ github.workflow }}-pr-${{ github.event.pull_request.number }}").replace("format('{0}-run-{1}', github.workflow, github.run_id)", "format('{0}-pr-{1}', github.workflow, github.event.pull_request.number)");
    assert.notEqual(shared, sources[key], `${key}: shared-group control mutates`);
    assert.throws(() => assertSupersession(key, YAML.parse(shared)), /distinct groups per PR run/, `negative control "${key} shared PR group" must fail the replay`);
  }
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

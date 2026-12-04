// delegation-router lot 1: offline replay of the 28–30/11 incidents plus the
// live-capacity cases (Fable exhausted, Astra exhausted until 04/12, agy auth
// outage then recovery, Carbon/Wonder design reviews, Neon/Hydrogen code
// reviews with Muse fallback, Opus refused everywhere, Ember for very simple
// builds, Muse Spark exhausted then back, 30/11 agy quota outage). No
// network, no MCP, no /tmp: every fixture is in memory; the CLI case reads
// the committed versioned policy file and takes request/snapshot inline.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  buildH2aRunInvocation,
  DelegationRouterError,
  effectiveModel,
  isRetiredModel,
  loadPolicyFile,
  parsePolicy,
  resolveClassTargets,
  resolveTargetKey,
  routeDelegation,
  validateH2aRunRequest
} from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const POLICY_PATH = join(HERE, "..", "delegation-router", "h-cond-2026-11-30.2.json");
const CLI_PATH = fileURLToPath(new URL("../dist/delegation-router/cli.js", import.meta.url));

const WS = "/home/antoinefa/src/h2a/tmp/h-cond/delegation-router";
const FABLE_RESET = "2026-12-03T06:00:00Z"; // 01:00 Toronto 03/12
const ASTRA_RESET = "2026-12-04T17:00:00Z"; // noon EST 04/12
const MUSE_RESET = "2026-11-30T00:00:00Z";
const AGY_QUOTA_RESET = "2026-12-03T07:00:00Z"; // 02:00 EST 03/12, shared agy quota

const PROFILES = {
  fable: "claude",
  astra: "codex",
  carbon: "agy",
  wonder_full: "muse",
  spark: "muse",
  ember: "muse",
  sol: "codex",
  neon: "agy",
  hydrogen: "agy",
  opus: "claude"
};

const policy = loadPolicyFile(POLICY_PATH);

function seats(...keys) {
  return keys.map((target) => ({
    target,
    accountRef: `local-${PROFILES[target]}-A`,
    remainingTokens: null,
    observedAt: "2026-11-28T20:00:00Z"
  }));
}
const ALL_SEATS = seats("fable", "astra", "carbon", "wonder_full", "spark", "ember", "sol", "neon", "hydrogen", "opus");

function snap(now, over = {}) {
  return { asOf: now, snapshotId: `snap-${now}`, seats: ALL_SEATS, ...over };
}

function req(over = {}) {
  return { requestId: "lot1-case", kind: "dossier", project: "h2a", workspace: WS, effort: "max", ...over };
}

const AGY_OUTAGE = {
  id: "agy-login-2811",
  realm: "agy-login/isolated",
  profiles: ["agy"],
  cause: "agy_auth_required",
  observedAt: "2026-11-28T15:39:00Z"
};
const FABLE_QUOTA = { seat: "fable", until: FABLE_RESET, note: "fable-window-0951" };
const ASTRA_QUOTA = { seat: "astra", until: ASTRA_RESET, note: "codex usage limit" };
const CARBON_QUOTA = { seat: "carbon", until: FABLE_RESET, note: "carbon pool window" };

test("versioned policy: classes validated and resolved, Terra retired, no frozen target by default", () => {
  assert.equal(policy.policyRevision, "h-cond/2026-11-30.2");
  assert.equal(policy.previousRevision.id, "h-cond/2026-11-30.1");
  assert.deepEqual([...policy.classes.ia_max.members], ["fable", "astra", "carbon", "wonder_full"]);
  for (const name of ["builder_very_simple", "builder_simple", "builder_complex"]) {
    assert.ok(Array.isArray(policy.classes[name].members), `${name} lists its (model, effort) members`);
    for (const m of policy.classes[name].members) {
      assert.equal(typeof m.attested, "boolean", `${name} member attestation is explicit`);
      assert.equal(m.attested, true, `${name} member ${m.model} is attested`);
    }
  }
  assert.ok(!policy.classes.builder_simple.members.some((m) => m.model === "claude-opus-5-5"), "Opus is not a builder");
  assert.ok(!policy.classes.builder_complex.members.some((m) => m.model === "claude-opus-5-5"), "Opus is not a builder");
  const sparkComplex = policy.classes.builder_complex.members.find((m) => m.model === "muse-spark-1.3");
  assert.equal(sparkComplex.effort, "xhigh", "builder_complex spark effort matches the target cap");
  assert.ok(policy.retired.some((r) => r.model === "gpt-5.6-terra"), "Terra is retired");
  for (const t of Object.values(policy.targets)) {
    assert.equal(isRetiredModel(policy, t.model), false, `${t.label} is not retired`);
  }
  for (const [name, rule] of Object.entries(policy.rules)) {
    assert.ok(rule.sources.length > 0, `${name} cites its owner decision`);
    assert.equal(rule.allow, undefined, `${name} has no frozen allow[] by default`);
    assert.equal(rule.deny, undefined, `${name} has no frozen deny[] by default`);
    assert.ok(Array.isArray(rule.allowClasses) && rule.allowClasses.length > 0, `${name} names classes`);
    assert.ok(Array.isArray(rule.denyClasses), `${name} names denyClasses`);
    for (const edge of rule.order) {
      assert.ok("class" in edge, `${name} orders classes, never frozen targets`);
      assert.equal(edge.target, undefined, `${name} order pins no target`);
    }
  }
  assert.deepEqual(resolveClassTargets(policy, "author_fable"), ["fable"]);
  assert.deepEqual(resolveClassTargets(policy, "code_agy"), ["neon", "hydrogen"]);
  assert.deepEqual(resolveClassTargets(policy, "builder_very_simple"), ["ember", "hydrogen"]);
  assert.equal(resolveTargetKey(policy, "gemini-4-carbon"), "carbon");
  assert.equal(resolveTargetKey(policy, "Astra"), "astra");
  assert.equal(effectiveModel(policy, "astra"), "gpt-6.2-astra");
  assert.equal(isRetiredModel(policy, "gpt-5.6-terra"), true);
  assert.equal(isRetiredModel(policy, "GPT-5.6-TERRA"), true);
});

test("classes resolve dynamically and retired models never route", () => {
  const now = "2026-11-28T20:41:00Z";
  const baseReq = req({ requestId: "lot1-class-01", kind: "code_review", authorModel: "muse-spark-1.3", effort: "high" });
  const base = routeDelegation({ request: baseReq, policy, snapshot: snap(now), now });
  assert.equal(base.status, "ready");
  assert.equal(base.selected.target, "neon", "code_agy resolves in class order (neon first)");
  const swapped = parsePolicy({
    ...JSON.parse(JSON.stringify(policy)),
    policyRevision: "h-cond/test-class-swap",
    classes: {
      ...JSON.parse(JSON.stringify(policy.classes)),
      code_agy: { description: "swapped", members: ["hydrogen", "neon"] }
    }
  });
  const rerouted = routeDelegation({ request: baseReq, policy: swapped, snapshot: snap(now), now });
  assert.equal(rerouted.status, "ready");
  assert.equal(rerouted.selected.target, "hydrogen", "swapping class members reroutes without touching rules");
  assert.throws(
    () =>
      parsePolicy({
        ...JSON.parse(JSON.stringify(policy)),
        policyRevision: "h-cond/test-retired-attested",
        classes: {
          ...JSON.parse(JSON.stringify(policy.classes)),
          code_agy: {
            description: "retired",
            members: [{ model: "gpt-5.6-terra", effort: "high", attested: true }]
          }
        }
      }),
    (e) => e instanceof DelegationRouterError && e.code === "policy_invalid",
    "an attested class member cannot name a retired model"
  );
  const pinnedTerra = routeDelegation({
    request: req({ requestId: "lot1-class-02", kind: "build", effort: "xhigh", onlyModel: "gpt-5.6-terra" }),
    policy,
    snapshot: snap(now),
    now
  });
  assert.equal(pinnedTerra.status, "refused");
  assert.equal(pinnedTerra.cause, "invalid_pin");
  assert.equal(pinnedTerra.launch, null);
});

test("28/11 dossier: Fable exhausted, Astra fallback at requested effort", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-dossier-01", brief: "Draft the delegation router decision dossier." }),
    policy,
    snapshot: snap(now, { quota: [FABLE_QUOTA], incidents: [AGY_OUTAGE] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "astra");
  assert.equal(receipt.selected.model, "gpt-6.2-astra");
  assert.equal(receipt.selected.profile, "codex");
  assert.equal(receipt.selected.requestedEffort, "max");
  assert.equal(receipt.selected.launchEffort, "max");
  assert.equal(receipt.launch.tool, "h2a_run");
  assert.equal(receipt.launch.arguments.model, "gpt-6.2-astra");
  assert.equal(receipt.launch.arguments.effort, "max");
  assert.equal(receipt.launch.arguments.gateway, "off");
  assert.equal(receipt.launch.arguments.background, true);
  assert.ok(!receipt.excluded.some((e) => e.target === "astra"), "selected target is not excluded (NB1)");
  const excluded = Object.fromEntries(receipt.excluded.map((e) => [e.target, e]));
  assert.equal(excluded.fable.cause, "quota_exhausted");
  assert.equal(excluded.fable.resetsAt, FABLE_RESET);
  assert.equal(excluded.wonder_full.cause, "outside_fallback_order");
  assert.equal(excluded.spark.cause, "role_not_permitted");
  assert.equal(excluded.opus.cause, "role_not_permitted");
});

test("design preserves the requested high effort across the fallback", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-design-01", kind: "design", effort: "high" }),
    policy,
    snapshot: snap(now, { quota: [FABLE_QUOTA], incidents: [AGY_OUTAGE] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "astra");
  assert.equal(receipt.selected.launchEffort, "high");
  assert.equal(receipt.launch.arguments.effort, "high");
});

test("29-30/11 author: Fable and Astra exhausted, Carbon alternates", () => {
  const now = "2026-11-30T12:00:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-dossier-02" }),
    policy,
    snapshot: snap(now, { quota: [FABLE_QUOTA, ASTRA_QUOTA] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "carbon");
  assert.equal(receipt.selected.launchEffort, "high");
  const excluded = Object.fromEntries(receipt.excluded.map((e) => [e.target, e]));
  assert.equal(excluded.fable.cause, "quota_exhausted");
  assert.equal(excluded.astra.cause, "quota_exhausted");
});

test("Fable usable again after its reset (max intent maps to xhigh native)", () => {
  const now = "2026-12-03T06:01:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-design-02", kind: "design" }),
    policy,
    snapshot: snap(now, { quota: [FABLE_QUOTA, ASTRA_QUOTA] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "fable");
  assert.equal(receipt.selected.launchEffort, "xhigh");
  assert.equal(receipt.launch.arguments.effort, "xhigh");
});

test("reset with stale health stays unknown, never guessed", () => {
  const now = "2026-12-03T06:01:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-design-03", kind: "design" }),
    policy,
    snapshot: snap(now, { quota: [FABLE_QUOTA, ASTRA_QUOTA], incidents: [AGY_OUTAGE], unverified: ["fable"] }),
    now
  });
  assert.equal(receipt.status, "deferred");
  const excluded = Object.fromEntries(receipt.excluded.map((e) => [e.target, e]));
  assert.equal(excluded.fable.cause, "availability_unknown");
  assert.equal(receipt.retryEvent, "evidence_refresh");
});

test("review, Fable author, Carbon blocked by the agy outage: Wonder Full max", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-01", kind: "dossier_review", authorModel: "claude-fable-5-2" }),
    policy,
    snapshot: snap(now, { incidents: [AGY_OUTAGE] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "wonder_full");
  assert.equal(receipt.selected.launchEffort, "max");
  assert.ok(!receipt.excluded.some((e) => e.target === "wonder_full"), "selected Wonder Full is not excluded");
});

test("review, Astra author, Carbon blocked: Wonder Full reviews (no wait)", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-02", kind: "dossier_review", authorModel: "gpt-6.2-astra" }),
    policy,
    snapshot: snap(now, { incidents: [AGY_OUTAGE] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "wonder_full");
  const excluded = Object.fromEntries(receipt.excluded.map((e) => [e.target, e]));
  assert.equal(excluded.carbon.cause, "agy_auth_required");
  assert.equal(excluded.astra.cause, "outside_fallback_order");
});

test("a repaired host login does not reopen the isolated lane (review moves to Wonder Full)", () => {
  const now = "2026-11-28T21:00:00Z";
  const hostOk = { id: "agy-login-host-ok", realm: "agy-login/host", profiles: ["agy"], cause: "agy_auth_required", observedAt: "2026-11-28T15:39:00Z", clearedAt: "2026-11-28T20:55:00Z" };
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-03", kind: "dossier_review", authorModel: "gpt-6.2-astra" }),
    policy,
    snapshot: snap(now, { incidents: [AGY_OUTAGE, hostOk] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "wonder_full");
  const excluded = Object.fromEntries(receipt.excluded.map((e) => [e.target, e]));
  assert.equal(excluded.carbon.cause, "agy_auth_required");
});

test("review, Carbon quota exhausted, Fable author: Wonder Full max", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-04", kind: "dossier_review", authorModel: "claude-fable-5-2" }),
    policy,
    snapshot: snap(now, { quota: [CARBON_QUOTA] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "wonder_full");
});

test("review, Carbon quota exhausted, Astra author: Wonder Full (not a wait for Carbon)", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-05", kind: "spec_review", authorModel: "gpt-6.2-astra" }),
    policy,
    snapshot: snap(now, { quota: [CARBON_QUOTA] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "wonder_full");
  const excluded = Object.fromEntries(receipt.excluded.map((e) => [e.target, e]));
  assert.equal(excluded.carbon.cause, "quota_exhausted");
  assert.equal(excluded.astra.cause, "outside_fallback_order");
});

test("quota plus outage keeps the quota restriction, review moves to Wonder Full", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-06", kind: "dossier_review", authorModel: "gpt-6.2-astra" }),
    policy,
    snapshot: snap(now, { quota: [CARBON_QUOTA], incidents: [AGY_OUTAGE] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "wonder_full");
});

test("Carbon restored: Astra-authored spec reviewed by Carbon at high native", () => {
  const now = "2026-11-29T10:00:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-07", kind: "spec_review", authorModel: "gpt-6.2-astra" }),
    policy,
    snapshot: snap(now),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "carbon");
  assert.equal(receipt.selected.model, "gemini-4-carbon");
  assert.equal(receipt.selected.requestedEffort, "max");
  assert.equal(receipt.selected.launchEffort, "high");
  assert.equal(receipt.launch.arguments.effort, "high");
});

test("author alias counts as the author: Carbon-authored dossier goes to Wonder Full", () => {
  const now = "2026-11-29T10:00:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-08", kind: "dossier_review", authorModel: "carbon" }),
    policy,
    snapshot: snap(now),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "wonder_full");
  const excluded = Object.fromEntries(receipt.excluded.map((e) => [e.target, e]));
  assert.equal(excluded.carbon.cause, "same_author");
});

test("Opus pinned for a dossier or spec review is refused, launch empty", () => {
  const now = "2026-11-28T20:41:00Z";
  for (const [id, kind] of [["lot1-rev-09", "dossier_review"], ["lot1-rev-10", "spec_review"]]) {
    const receipt = routeDelegation({
      request: req({ requestId: id, kind, authorModel: "gpt-6.2-astra", onlyModel: "Opus" }),
      policy,
      snapshot: snap(now),
      now
    });
    assert.equal(receipt.status, "refused");
    assert.equal(receipt.cause, "policy_denied");
    assert.equal(receipt.selected, null);
    assert.equal(receipt.launch, null);
  }
});

test("Opus pinned for a code review is refused: Opus never re-reads", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-09b", kind: "code_review", authorModel: "muse-spark-1.3", onlyModel: "opus" }),
    policy,
    snapshot: snap(now),
    now
  });
  assert.equal(receipt.status, "refused");
  assert.equal(receipt.cause, "policy_denied");
  assert.equal(receipt.selected, null);
  assert.equal(receipt.launch, null);
});

test("a legal pin with no enabled assignment waits (Fable is allowed but unordered for design review)", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-11", kind: "dossier_review", authorModel: "claude-fable-5-2", onlyModel: "claude-fable-5-2" }),
    policy,
    snapshot: snap(now),
    now
  });
  assert.equal(receipt.status, "deferred");
});

test("agy effort cap: a revision ordering Carbon for authorship refuses xhigh, maps max to high", () => {
  const now = "2026-11-29T10:00:00Z";
  const revised = parsePolicy({
    ...JSON.parse(JSON.stringify(policy)),
    policyRevision: "h-cond/test-carbon-author",
    classes: {
      ...JSON.parse(JSON.stringify(policy.classes)),
      author_carbon_first: { description: "test", members: ["carbon"] }
    },
    roles: { ...JSON.parse(JSON.stringify(policy.roles)) },
    rules: {
      ...JSON.parse(JSON.stringify(policy.rules)),
      author: {
        ...policy.rules.author,
        allowClasses: ["author_fable", "author_carbon_first"],
        order: [{ class: "author_fable" }, { class: "author_carbon_first", afterClass: "author_fable", on: ["quota_exhausted"] }]
      }
    }
  });
  const capped = routeDelegation({
    request: req({ requestId: "lot1-rev-12", effort: "xhigh" }),
    policy: revised,
    snapshot: snap(now, { quota: [FABLE_QUOTA] }),
    now
  });
  assert.equal(capped.status, "deferred");
  const excluded = Object.fromEntries(capped.excluded.map((e) => [e.target, e]));
  assert.equal(excluded.carbon.cause, "effort_unsupported");
  const mapped = routeDelegation({
    request: req({ requestId: "lot1-rev-12b" }),
    policy: revised,
    snapshot: snap(now, { quota: [FABLE_QUOTA] }),
    now
  });
  assert.equal(mapped.status, "ready");
  assert.equal(mapped.selected.target, "carbon");
  assert.equal(mapped.selected.launchEffort, "high");
});

test("build while agy is down: Spark at the requested effort", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-build-01", kind: "build", effort: "xhigh", brief: "Build the lane." }),
    policy,
    snapshot: snap(now, { incidents: [AGY_OUTAGE] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "spark");
  assert.equal(receipt.selected.model, "muse-spark-1.3");
  assert.equal(receipt.launch.arguments.headless, false);
});

test("Muse Spark exhausted with the whole build pool: wait, then back", () => {
  const down = "2026-11-29T16:10:00Z";
  const poolQuota = [
    { seat: "spark", until: MUSE_RESET, note: "muse seat reset" },
    { seat: "sol", until: MUSE_RESET, note: "muse seat reset" },
    { seat: "neon", until: MUSE_RESET, note: "muse seat reset" },
    { seat: "ember", until: MUSE_RESET, note: "muse seat reset" },
    { seat: "hydrogen", until: MUSE_RESET, note: "muse seat reset" }
  ];
  const waiting = routeDelegation({
    request: req({ requestId: "lot1-build-02", kind: "build", effort: "xhigh" }),
    policy,
    snapshot: snap(down, { quota: poolQuota }),
    now: down
  });
  assert.equal(waiting.status, "deferred");
  assert.equal(waiting.retryAt, MUSE_RESET);
  const back = "2026-11-30T00:00:01Z";
  const ready = routeDelegation({
    request: req({ requestId: "lot1-build-03", kind: "build", effort: "xhigh" }),
    policy,
    snapshot: snap(back, { quota: poolQuota }),
    now: back
  });
  assert.equal(ready.status, "ready");
  assert.equal(ready.selected.target, "spark");
});

test("Spark exhausted alone: Sol, then Ember for a very simple parallel build", () => {
  const now = "2026-11-29T16:10:00Z";
  const solSelected = routeDelegation({
    request: req({ requestId: "lot1-build-04", kind: "build", effort: "xhigh" }),
    policy,
    snapshot: snap(now, { quota: [{ seat: "spark", until: MUSE_RESET, note: "spark reset" }] }),
    now
  });
  assert.equal(solSelected.status, "ready");
  assert.equal(solSelected.selected.target, "sol");
  const emberSelected = routeDelegation({
    request: req({ requestId: "lot1-build-05", kind: "build", effort: "xhigh" }),
    policy,
    snapshot: snap(now, {
      quota: [
        { seat: "spark", until: MUSE_RESET, note: "spark reset" },
        { seat: "sol", until: MUSE_RESET, note: "sol reset" },
        { seat: "neon", until: MUSE_RESET, note: "neon reset" }
      ]
    }),
    now
  });
  assert.equal(emberSelected.status, "ready");
  assert.equal(emberSelected.selected.target, "ember");
});

test("code review of a Spark build: Neon reviews, Opus never routes", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-crew-01", kind: "code_review", authorModel: "muse-spark-1.3", effort: "high" }),
    policy,
    snapshot: snap(now),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "neon");
  assert.equal(receipt.selected.launchEffort, "high");
  const excluded = Object.fromEntries(receipt.excluded.map((e) => [e.target, e]));
  assert.equal(excluded.opus.cause, "role_not_permitted");
});

test("code review while agy is down: Wonder Full reviews the Spark build", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-crew-02", kind: "code_review", authorModel: "muse-spark-1.3", effort: "high" }),
    policy,
    snapshot: snap(now, { incidents: [AGY_OUTAGE] }),
    now
  });
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.target, "wonder_full");
  const excluded = Object.fromEntries(receipt.excluded.map((e) => [e.target, e]));
  assert.equal(excluded.neon.cause, "agy_auth_required");
  assert.equal(excluded.hydrogen.cause, "agy_auth_required");
  assert.equal(excluded.opus.cause, "role_not_permitted");
});

test("shared agy login blocks Carbon, Neon and Hydrogen from one incident", () => {
  const now = "2026-11-28T20:41:00Z";
  const design = routeDelegation({
    request: req({ requestId: "lot1-shared-01", kind: "spec_review", authorModel: "gpt-6.2-astra" }),
    policy,
    snapshot: snap(now, { incidents: [AGY_OUTAGE] }),
    now
  });
  const designExcluded = Object.fromEntries(design.excluded.map((e) => [e.target, e]));
  assert.equal(designExcluded.carbon.cause, "agy_auth_required");
  const code = routeDelegation({
    request: req({ requestId: "lot1-shared-02", kind: "code_review", authorModel: "muse-spark-1.3", effort: "high" }),
    policy,
    snapshot: snap(now, { incidents: [AGY_OUTAGE] }),
    now
  });
  const codeExcluded = Object.fromEntries(code.excluded.map((e) => [e.target, e]));
  assert.equal(codeExcluded.neon.cause, "agy_auth_required");
  assert.equal(codeExcluded.hydrogen.cause, "agy_auth_required");
  const build = routeDelegation({
    request: req({ requestId: "lot1-shared-03", kind: "build", effort: "xhigh" }),
    policy,
    snapshot: snap(now, {
      incidents: [AGY_OUTAGE],
      quota: [
        { seat: "spark", until: AGY_QUOTA_RESET, note: "force agy evaluation" },
        { seat: "sol", until: AGY_QUOTA_RESET, note: "force agy evaluation" },
        { seat: "ember", until: AGY_QUOTA_RESET, note: "force agy evaluation" }
      ]
    }),
    now
  });
  assert.equal(build.status, "deferred");
  const buildExcluded = Object.fromEntries(build.excluded.map((e) => [e.target, e]));
  assert.equal(buildExcluded.neon.cause, "agy_auth_required");
  assert.equal(buildExcluded.hydrogen.cause, "agy_auth_required");
});

test("30/11 agy quota exhausted: builds on Muse, design on Wonder Full, code on Wonder Full, never Opus", () => {
  const now = "2026-11-30T12:00:00Z";
  const quota = [
    { seat: "carbon", until: AGY_QUOTA_RESET, note: "agy quota 30/11" },
    { seat: "neon", until: AGY_QUOTA_RESET, note: "agy quota 30/11" },
    { seat: "hydrogen", until: AGY_QUOTA_RESET, note: "agy quota 30/11" }
  ];
  const build = routeDelegation({
    request: req({ requestId: "lot1-3011-build", kind: "build", effort: "xhigh", brief: "Build the lane." }),
    policy,
    snapshot: snap(now, { quota }),
    now
  });
  assert.equal(build.status, "ready");
  assert.equal(build.selected.profile, "muse");
  assert.equal(build.selected.target, "spark");
  const design = routeDelegation({
    request: req({ requestId: "lot1-3011-design", kind: "spec_review", authorModel: "gpt-6.2-astra" }),
    policy,
    snapshot: snap(now, { quota }),
    now
  });
  assert.equal(design.status, "ready");
  assert.equal(design.selected.target, "wonder_full");
  const code = routeDelegation({
    request: req({ requestId: "lot1-3011-code", kind: "code_review", authorModel: "muse-spark-1.3", effort: "high" }),
    policy,
    snapshot: snap(now, { quota }),
    now
  });
  assert.equal(code.status, "ready");
  assert.ok(["wonder_full", "spark"].includes(code.selected.target), "code review falls back to Muse");
  for (const receipt of [build, design, code]) {
    const excluded = Object.fromEntries(receipt.excluded.map((e) => [e.target, e]));
    assert.equal(excluded.opus.cause, "role_not_permitted", "Opus never routes");
    assert.ok(receipt.selected.target !== "opus");
  }
  const designExcluded = Object.fromEntries(design.excluded.map((e) => [e.target, e]));
  assert.equal(designExcluded.carbon.cause, "quota_exhausted");
  assert.equal(designExcluded.carbon.resetsAt, AGY_QUOTA_RESET);
  const codeExcluded = Object.fromEntries(code.excluded.map((e) => [e.target, e]));
  assert.equal(codeExcluded.neon.cause, "quota_exhausted");
  assert.equal(codeExcluded.hydrogen.cause, "quota_exhausted");
});

test("unknown review author stays unverified", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-rev-13", kind: "spec_review" }),
    policy,
    snapshot: snap(now),
    now
  });
  assert.equal(receipt.status, "deferred");
  assert.equal(receipt.cause, "author_unverified");
  assert.equal(receipt.retryEvent, "author_verified");
});

test("review already claimed, station gates: one slot, no second lane", () => {
  const now = "2026-11-28T20:41:00Z";
  const baseReq = { requestId: "lot1-rev-14", kind: "dossier_review", authorModel: "gpt-6.2-astra" };
  const claimed = routeDelegation({ request: req(baseReq), policy, snapshot: snap(now, { reviewClaimed: true }), now });
  assert.equal(claimed.status, "deferred");
  assert.equal(claimed.cause, "review_claimed");
  for (const gate of ["host_pressure", "lane_cap"]) {
    const receipt = routeDelegation({ request: req(baseReq), policy, snapshot: snap(now, { hostGate: gate }), now });
    assert.equal(receipt.status, "deferred");
    assert.equal(receipt.cause, gate);
  }
});

test("dispatch mode is refused: lot 1 plans, the shared claim ships in lot 3", () => {
  const now = "2026-11-28T20:41:00Z";
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-disp-01", mode: "dispatch" }),
    policy,
    snapshot: snap(now),
    now
  });
  assert.equal(receipt.status, "refused");
  assert.equal(receipt.cause, "dispatch_unavailable");
});

test("stale snapshot fails closed before planning", () => {
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-stale-01" }),
    policy,
    snapshot: snap("2026-11-28T20:41:00Z"),
    now: "2026-11-30T20:41:00Z"
  });
  assert.equal(receipt.status, "deferred");
  assert.equal(receipt.cause, "snapshot_stale");
});

test("exact launch: argv matches the canonical invocation builder, payload validates", () => {
  // Hermetic on any checkout: the workspace is the package dir itself, which
  // exists wherever this test runs (never a machine-specific absolute path).
  const now = "2026-11-28T20:41:00Z";
  const workspace = join(HERE, "..");
  const root = join(HERE, "..", "..", "..");
  const receipt = routeDelegation({
    request: req({ requestId: "lot1-dossier-01", workspace, brief: "Draft the delegation router decision dossier." }),
    policy,
    snapshot: snap(now, { quota: [FABLE_QUOTA], incidents: [AGY_OUTAGE] }),
    now
  });
  assert.equal(receipt.status, "ready");
  const args = receipt.launch.arguments;
  assert.equal(args.workspace, workspace);
  const validated = validateH2aRunRequest({ ...args }, root);
  const invocation = buildH2aRunInvocation(validated, "h2a");
  assert.deepEqual(receipt.launch.argv.split(" "), ["h2a", ...invocation.args.slice(1)]);
  assert.equal(invocation.input, args.prompt);
  assert.equal(invocation.cwd, workspace);
});

test("contradictory configuration returns policy_invalid before dispatch", () => {
  const raw = JSON.parse(JSON.stringify({ ...policy, version: 1 }));
  raw.rules.author.order = [
    { class: "author_astra", afterClass: "author_fable", on: ["quota_exhausted"] },
    { class: "author_fable", afterClass: "author_astra", on: ["quota_exhausted"] }
  ];
  assert.throws(() => parsePolicy(raw), (e) => e instanceof DelegationRouterError && e.code === "policy_invalid");
  assert.throws(() => parsePolicy({ version: 1 }), (e) => e instanceof DelegationRouterError);
});

test("local plan CLI replays the dossier case with MCP disconnected", () => {
  const now = "2026-11-28T20:41:00Z";
  const request = req({ requestId: "lot1-cli-01", brief: "Draft the delegation router decision dossier." });
  const snapshot = snap(now, { quota: [FABLE_QUOTA], incidents: [AGY_OUTAGE] });
  const child = spawnSync(process.execPath, [CLI_PATH, "plan", "--policy", POLICY_PATH, "--request-stdin", "--snapshot", JSON.stringify(snapshot), "--json", "--now", now], {
    input: JSON.stringify(request),
    encoding: "utf8",
    env: { ...process.env }
  });
  assert.equal(child.status, 0, child.stderr);
  const receipt = JSON.parse(child.stdout);
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.selected.model, "gpt-6.2-astra");
  assert.equal(
    receipt.launch.argv,
    `h2a run codex ${WS} --no-attach --background --json --name lot1-cli-01-1 --prompt-stdin --no-h2a --no-gw --model gpt-6.2-astra --effort max --headless`
  );
});

test("local plan CLI refuses the Opus review pin with an empty launch", () => {
  const now = "2026-11-28T20:41:00Z";
  const request = req({ requestId: "lot1-cli-02", kind: "spec_review", authorModel: "gpt-6.2-astra", onlyModel: "opus" });
  const child = spawnSync(process.execPath, [CLI_PATH, "plan", "--policy", POLICY_PATH, "--request-stdin", "--snapshot", JSON.stringify(snap(now)), "--json", "--now", now], {
    input: JSON.stringify(request),
    encoding: "utf8"
  });
  assert.equal(child.status, 0, child.stderr);
  const receipt = JSON.parse(child.stdout);
  assert.equal(receipt.status, "refused");
  assert.equal(receipt.cause, "policy_denied");
  assert.equal(receipt.launch, null);
});

test("local plan CLI fails closed on bad input and bad policy", () => {
  const bad = spawnSync(process.execPath, [CLI_PATH, "plan", "--policy", POLICY_PATH, "--request", "{nope", "--snapshot", "{}", "--json"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  const missing = spawnSync(process.execPath, [CLI_PATH, "plan", "--request", "{}", "--snapshot", "{}", "--json"], { encoding: "utf8" });
  assert.equal(missing.status, 1);
});

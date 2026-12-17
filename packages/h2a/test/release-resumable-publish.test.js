import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import YAML from "yaml";
import { runWithRetry, isTransientSigstoreError, classifyViewResult, isVersionProbe, BACKOFF_SECONDS } from "../../../scripts/npm-publish-retry.mjs";

const RELEASE = YAML.parse(readFileSync(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8"));
const steps = RELEASE.jobs.publish.steps;
const at = (predicate) => steps.findIndex(predicate);

// #821: dependency order (focus, track, runtime, h2a, cli); a failed step ends the job.
test("#821: lockstep packages publish in dependency order, focus first", () => {
  const order = ["focus", "track", "h2a-runtime", "h2a", "h2a-cli", "cli"].map((n) => at((s) => String(s.name).startsWith(`Publish @sentropic/${n} (`)));
  assert.ok(order.every((i) => i !== -1));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test("#821: no publish step can be skipped past a failure, and every publish keeps its provenance/tag/tarball gates", () => {
  const pubs = steps.filter((s) => String(s.name).startsWith("Publish @sentropic/"));
  assert.equal(pubs.length, 6);
  for (const s of pubs) {
    assert.equal(s["continue-on-error"], undefined);
    assert.equal(s.if, undefined);
    assert.match(s.run, /sha256sum --check --strict sha256sums\.txt/);
    assert.match(s.run, /exit 1/);
    assert.ok(s.run.includes('tagArgs="--tag next"'), "RC tag next is unchanged");
  }
  assert.match(pubs.find((s) => s.name.includes("focus")).run, /--provenance/);
  assert.match(pubs.find((s) => s.name.includes("@sentropic/cli ")).run, /--provenance/);
});

test("#821: the retry shim is installed before the first publish", () => {
  const shim = at((s) => String(s.run ?? "").includes("npm-publish-retry.mjs"));
  assert.ok(shim !== -1 && shim < at((s) => String(s.name).startsWith("Publish @sentropic/")));
});

const tlog = { status: 1, output: "npm error code TLOG_CREATE_ENTRY_ERROR\nerror creating tlog entry (500)" };
test("#821: sigstore transparency-log errors are retried, max 3 tries", async () => {
  assert.ok(isTransientSigstoreError(tlog.output));
  assert.equal(BACKOFF_SECONDS.length, 2);
  const delays = [];
  let calls = 0;
  assert.equal(await runWithRetry(() => (++calls < 3 ? tlog : { status: 0, output: "" }), { sleep: async (s) => delays.push(s) }), 0);
  assert.equal(calls, 3);
  calls = 0;
  assert.equal(await runWithRetry(() => (calls++, tlog), { sleep: async () => {} }), 1);
  assert.equal(calls, 3, "never more than 3 tries");
});

test("#821: non-sigstore failures are not retried", async () => {
  let calls = 0;
  assert.equal(await runWithRetry(() => (calls++, { status: 1, output: "npm error code E403" }), { sleep: async () => {} }), 1);
  assert.equal(calls, 1);
});

test("#821: successful provenance followed by E422 does not trigger a retry", async () => {
  const output = "npm notice Provenance statement published to transparency log: https://search.sigstore.dev/?logIndex=500\nnpm error code E422";
  let calls = 0;
  assert.equal(await runWithRetry(() => {
    calls += 1;
    return { status: 1, output };
  }, { sleep: async () => {} }), 1);
  assert.equal(calls, 1);
});

test("#821: a network/5xx error on npm view is indeterminate, never absent", () => {
  assert.equal(classifyViewResult({ status: 0, output: "0.1.0" }), "present");
  assert.equal(classifyViewResult({ status: 1, output: "npm error code E404\nnpm error 404 Not Found" }), "absent");
  for (const output of ["npm error code ECONNRESET", "npm error code ETIMEDOUT", "npm error code E503", "", undefined]) {
    assert.equal(classifyViewResult({ status: 1, output }), "indeterminate");
  }
  assert.ok(isVersionProbe(["view", "@sentropic/focus@1.0.0", "version"]));
  assert.ok(!isVersionProbe(["view", "@sentropic/focus", "dist-tags.latest"]));
});

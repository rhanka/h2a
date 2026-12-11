import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import YAML from "yaml";
import { checkPublishVersion } from "../../../scripts/check-publish-version.mjs";
import { runWithRetry, isTransientSigstoreError } from "../../../scripts/npm-publish-retry.mjs";

const workflow = readFileSync(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8");
const RELEASE = YAML.parse(workflow);
const steps = RELEASE.jobs.publish.steps;
const at = (predicate) => steps.findIndex(predicate);

// #821: dependency order, first failure stops, `next` moves only when complete.
test("#821: focus and track publish before h2a-runtime; runtime before h2a and h2a-cli", () => {
  const order = ["track", "focus", "h2a-runtime", "h2a", "h2a-cli"].map((n) => at((s) => String(s.name).startsWith(`Publish @sentropic/${n} (`)));
  assert.ok(order.every((i) => i !== -1));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test("#821: RC publishes stage on a non-next tag; next moves in one final step after every package", () => {
  const publishes = steps.filter((s) => String(s.run ?? "").includes('npm publish "./dist-tarballs/'));
  for (const s of publishes) assert.ok(!s.run.includes('--tag next'), "a per-package publish must never move next");
  const finalize = at((s) => String(s.run ?? "").includes("npm dist-tag add"));
  assert.ok(finalize > at((s) => String(s.name).startsWith("Publish @sentropic/h2a-cli (")), "next moves after the last package");
  const run = steps[finalize].run;
  for (const n of ["track", "focus", "h2a-runtime", "h2a", "h2a-cli"]) assert.match(run, new RegExp(`for name in [^;]*\\b${n}\\b`));
  assert.ok(!run.includes("--warn-only"), "visibility of every package is a hard gate before tagging");
});

test("#821: the retry shim is installed before the first publish", () => {
  const shim = at((s) => String(s.run ?? "").includes("npm-publish-retry.mjs"));
  assert.ok(shim !== -1 && shim < at((s) => String(s.run ?? "").includes('npm publish "./dist-tarballs/')));
});

const sri = "sha512-AAA";
const PKGS = ["track", "focus", "h2a-runtime", "h2a", "h2a-cli"].map((n) => ({ name: `@sentropic/${n}`, version: "0.98.12-rc.28" }));
const run = (published, { remote = sri, local = sri } = {}) => {
  const logs = [];
  const summary = checkPublishVersion({
    mode: "release", packages: PKGS, log: (l) => logs.push(l),
    readRegistry: (name) => (published.includes(name) ? { status: "listed", versions: ["0.98.12-rc.28", "0.98.12-rc.29"] } : { status: "absent" }),
    integrity: () => ({ local, remote }),
  });
  return { summary, logs };
};

test("#821: a rerun/backfill resumes — published packages with the expected integrity do not block, even when superseded", () => {
  const { summary } = run(["@sentropic/track", "@sentropic/h2a-runtime"]);
  assert.equal(summary.failed, false);
});

test("#821: an already published version with DIFFERENT bytes still refuses to republish", () => {
  const { summary } = run(["@sentropic/track"], { remote: "sha512-BBB" });
  assert.equal(summary.failed, true);
});

test("#821: without integrity evidence the guard stays strict", () => {
  const summary = checkPublishVersion({ mode: "release", packages: PKGS.slice(0, 1), log() {}, readRegistry: () => ({ status: "listed", versions: ["0.98.12-rc.28"] }) });
  assert.equal(summary.failed, true);
});

const tlog = { status: 1, output: "npm error code TLOG_CREATE_ENTRY_ERROR\nerror creating tlog entry (500)" };
test("#821: sigstore transparency-log errors are retried with bounded backoff", async () => {
  assert.ok(isTransientSigstoreError(tlog.output));
  const delays = [];
  let calls = 0;
  const code = await runWithRetry(() => (++calls < 3 ? tlog : { status: 0, output: "" }), { delays: [1, 2, 4], sleep: async (s) => delays.push(s) });
  assert.equal(code, 0);
  assert.deepEqual(delays, [1, 2]);
});

test("#821: retries are bounded and non-sigstore failures are not retried", async () => {
  let calls = 0;
  assert.equal(await runWithRetry(() => (calls++, tlog), { delays: [1, 2], sleep: async () => {} }), 1);
  assert.equal(calls, 3);
  calls = 0;
  assert.equal(await runWithRetry(() => (calls++, { status: 1, output: "npm error code E403" }), { delays: [1, 2], sleep: async () => {} }), 1);
  assert.equal(calls, 1);
});

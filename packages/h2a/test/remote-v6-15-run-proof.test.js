// Remote V6 increment 15 · Run proof (DESIGN §3 Q, local half; §4 row 15).
// RED: PID reuse and title collision. GREEN: one verified execution.
// Pure fixtures only: no /proc, no store, no network, no real host.

import assert from "node:assert/strict";
import test from "node:test";

const mod = await import("../dist/runtime/remote-agent/run-proof.js").catch(() => ({}));
const api = () => {
  assert.equal(typeof mod.proveRun, "function", "proveRun is exported");
  assert.equal(typeof mod.recheckRun, "function", "recheckRun is exported");
  assert.equal(typeof mod.resolveRun, "function", "resolveRun is exported");
  assert.equal(typeof mod.awaitRun, "function", "awaitRun is exported");
  return mod;
};

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
const run = (over = {}) => ({
  launchId: "launch-aaaa", bootId: "boot-fixture-1", pidNamespace: "4026531836", pid: 4242, startTime: 1000,
  sid: "sid-fixture-a", generation: "gen-1", incarnation: "inc-1",
  providerSession: "provider-session-a", providerThread: "provider-thread-a", ...over
});

test("one verified execution yields a stable opaque runId", () => {
  const { proveRun } = api();
  const a = proveRun(KEY, run(), run());
  assert.equal(a.ok, true);
  assert.match(a.runId, /^run_[A-Za-z0-9_-]{43}$/);
  assert.equal(proveRun(KEY, run(), run()).runId, a.runId, "stable for the same execution");
  for (const raw of ["4242", "sid-fixture-a", "launch-aaaa", "provider-thread-a"]) assert.ok(!a.runId.includes(raw));
  assert.notEqual(proveRun(OTHER_KEY, run(), run()).runId, a.runId, "keyed by a local secret");
});

test("PID reuse: same pid with another process birth is refused", () => {
  const { proveRun, recheckRun } = api();
  assert.deepEqual(proveRun(KEY, run(), run({ startTime: 2000 })), { ok: false, reason: "run-changed" });
  const proof = proveRun(KEY, run(), run());
  assert.deepEqual(recheckRun(KEY, proof, run({ startTime: 2000 })), { ok: false, reason: "run-changed" });
  assert.deepEqual(recheckRun(KEY, proof, run({ bootId: "boot-fixture-2" })), { ok: false, reason: "run-changed" });
});

test("every tuple member is rechecked", () => {
  const { proveRun, recheckRun } = api();
  const proof = proveRun(KEY, run(), run());
  for (const field of ["launchId", "pidNamespace", "sid", "generation", "incarnation", "providerSession", "providerThread"])
    assert.deepEqual(recheckRun(KEY, proof, run({ [field]: "changed" })), { ok: false, reason: "run-changed" }, field);
  assert.deepEqual(recheckRun(KEY, proof, undefined), { ok: false, reason: "run-not-live" });
  assert.deepEqual(recheckRun(KEY, { ...proof, runId: proveRun(OTHER_KEY, run(), run()).runId }, run()), { ok: false, reason: "run-changed" });
  assert.equal(recheckRun(KEY, proof, run()).ok, true);
});

test("title collision: two same-title runs never resolve to each other", () => {
  const { proveRun, resolveRun } = api();
  const first = run(), second = run({ launchId: "launch-bbbb", pid: 4343, startTime: 1100,
    sid: "sid-fixture-b", providerSession: "provider-session-b", providerThread: "provider-thread-b" });
  const a = proveRun(KEY, first, first), b = proveRun(KEY, second, second);
  assert.notEqual(a.runId, b.runId);
  assert.equal(resolveRun(KEY, a.runId, [second, first]).tuple.launchId, "launch-aaaa");
  assert.equal(resolveRun(KEY, b.runId, [second, first]).tuple.launchId, "launch-bbbb");
  // A title or path is not run evidence: a candidate carrying one is refused.
  assert.deepEqual(proveRun(KEY, { ...first, title: "fix bug" }, first), { ok: false, reason: "malformed-evidence" });
  assert.deepEqual(resolveRun(KEY, a.runId, [{ ...first, title: "fix bug" }]), { ok: false, reason: "malformed-evidence" });
  assert.deepEqual(resolveRun(KEY, a.runId, [{ ...first, cwd: "/work/fixture" }]), { ok: false, reason: "malformed-evidence" });
});

test("never match by sid alone; duplicates are ambiguous", () => {
  const { proveRun, resolveRun } = api();
  const a = proveRun(KEY, run(), run());
  assert.deepEqual(resolveRun(KEY, a.runId, [run({ generation: "gen-2" })]), { ok: false, reason: "unknown-run" });
  assert.deepEqual(resolveRun(KEY, a.runId, [run({ providerThread: "provider-thread-z" })]), { ok: false, reason: "unknown-run" });
  assert.deepEqual(resolveRun(KEY, a.runId, [run(), run()]), { ok: false, reason: "ambiguous-run" });
  assert.deepEqual(resolveRun(KEY, "run_forged", [run()]), { ok: false, reason: "unknown-run" });
});

test("malformed evidence and weak keys are refused", () => {
  const { proveRun } = api();
  for (const bad of [{ pid: 0 }, { pid: 1.5 }, { startTime: -1 }, { sid: "" }, { generation: " " }, { launchId: "a\nb" }, { providerThread: 7 }])
    assert.deepEqual(proveRun(KEY, run(bad), run(bad)), { ok: false, reason: "malformed-evidence" }, JSON.stringify(bad));
  const { providerThread: _drop, ...missing } = run();
  assert.deepEqual(proveRun(KEY, missing, missing), { ok: false, reason: "malformed-evidence" });
  assert.deepEqual(proveRun(KEY, run(), undefined), { ok: false, reason: "run-not-live" });
  assert.throws(() => proveRun(Buffer.alloc(16), run(), run()), /key/);
});

test("awaitRun rechecks after the wait and keeps the wait result", async () => {
  const { proveRun, awaitRun } = api();
  const proof = proveRun(KEY, run(), run());
  let live = run();
  const ok = await awaitRun(KEY, proof, async () => "waited", () => live);
  assert.deepEqual(ok, { ok: true, runId: proof.runId, value: "waited" });
  const reused = await awaitRun(KEY, proof, async () => { live = run({ startTime: 5000 }); return "waited"; }, () => live);
  assert.deepEqual(reused, { ok: false, reason: "run-changed" });
  const gone = await awaitRun(KEY, proof, async () => "waited", () => undefined);
  assert.deepEqual(gone, { ok: false, reason: "run-not-live" });
});

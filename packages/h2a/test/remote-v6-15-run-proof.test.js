// Remote V6 increment 15 · Run proof (DESIGN §3 Q, local half; §4 row 15).
// RED: PID reuse and title collision. GREEN: one verified execution.
// Pure fixtures only: no /proc, no store, no network, no real host. Live
// evidence comes from fixture sources standing in for the trusted local
// adapter (native inventory + provider evidence), re-read on every call.

import assert from "node:assert/strict";
import test from "node:test";

const mod = await import("../dist/runtime/remote-agent/run-proof.js").catch(() => ({}));
const ids = await import("../dist/runtime/remote-agent/wire-ids.js");
const api = () => {
  for (const name of ["proveLiveRun", "resolveLiveRun", "awaitLiveRun", "resolveRun"])
    assert.equal(typeof mod[name], "function", `${name} is exported`);
  for (const name of ["proveRun", "recheckRun", "awaitRun"])
    assert.equal(mod[name], undefined, `${name} (caller-supplied observation) is not exported`);
  return mod;
};

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
const A = { nativeId: "native-a", launchId: "launch-aaaa", pid: 4242, startTime: 1000, session: "provider-session-a", thread: "provider-thread-a" };
const B = { nativeId: "native-b", launchId: "launch-bbbb", pid: 4343, startTime: 1100, session: "provider-session-b", thread: "provider-thread-b" };
const pin = (r, over = {}) => ({
  launchId: r.launchId, bootId: "boot-fixture-1", pidNamespace: "4026531836", pid: r.pid, startTime: r.startTime,
  sid: ids.nativeCatalogueSid(r.nativeId), generation: "gen-1", incarnation: "inc-1",
  providerSession: r.session, providerThread: r.thread, ...over
});
const obs = (r) => ({
  title: "fix bug", cwd: "/work/fixture", nativeId: r.nativeId, providerSession: r.session, providerThread: r.thread,
  evidence: { launchId: r.launchId, agentProcessIdentity: { machineId: "m-fixture", bootId: "boot-fixture-1",
    pidNamespace: "4026531836", nsNet: "4026531840", pid: r.pid, startTime: r.startTime } }
});
const native = (r, over = {}) => ({ id: r.nativeId, generation: "gen-1", incarnation: "inc-1", status: "running", socketPath: "/run/fixture.sock", ...over });
// Live world: mutable; every read returns a fresh copy.
const world = (runs, extra = {}) => {
  const w = { runs, complete: true, nativeComplete: true, reads: 0, ...extra };
  w.sources = {
    readNativeInventory: async () => { w.reads++; if (w.nativeDown) throw new Error("down");
      return { complete: w.nativeComplete, sessions: w.runs.map((r) => native(r, r.native)) }; },
    readProviderRuns: async () => ({ complete: w.complete, runs: w.runs.map(obs) })
  };
  return w;
};

test("one verified execution yields a stable opaque runId from fresh live evidence", async () => {
  const { proveLiveRun } = api();
  const w = world([A]);
  const a = await proveLiveRun(KEY, pin(A), w.sources);
  assert.equal(a.ok, true);
  assert.match(a.runId, /^run_[A-Za-z0-9_-]{43}$/);
  assert.ok(w.reads >= 1, "evidence is read, not supplied");
  assert.equal((await proveLiveRun(KEY, pin(A), w.sources)).runId, a.runId, "stable");
  for (const raw of ["4242", "native-a", "launch-aaaa", "provider-thread-a"]) assert.ok(!a.runId.includes(raw));
  assert.notEqual((await proveLiveRun(OTHER_KEY, pin(A), w.sources)).runId, a.runId, "keyed by a local secret");
});

test("refused when fresh evidence is unavailable or incomplete", async () => {
  const { proveLiveRun } = api();
  for (const extra of [{ nativeDown: true }, { nativeComplete: false }, { complete: false }])
    assert.deepEqual(await proveLiveRun(KEY, pin(A), world([A], extra).sources), { ok: false, reason: "run-not-live" }, JSON.stringify(extra));
  assert.deepEqual(await proveLiveRun(KEY, pin(A), world([]).sources), { ok: false, reason: "run-not-live" });
  assert.deepEqual(await proveLiveRun(KEY, pin(A), world([{ ...A, native: { status: "exited" } }]).sources), { ok: false, reason: "run-not-live" });
  assert.deepEqual(await proveLiveRun(KEY, pin(A), { readNativeInventory: async () => ({ complete: true, sessions: [] }),
    readProviderRuns: async () => { throw new Error("down"); } }), { ok: false, reason: "run-not-live" });
});

test("PID reuse during a wait is refused on the re-read", async () => {
  const { proveLiveRun, awaitLiveRun } = api();
  const w = world([A]);
  const proof = await proveLiveRun(KEY, pin(A), w.sources);
  assert.deepEqual(await awaitLiveRun(KEY, proof, async () => "waited", w.sources), { ok: true, runId: proof.runId, value: "waited" });
  const reused = await awaitLiveRun(KEY, proof, async () => { w.runs = [{ ...A, startTime: 5000 }]; return "waited"; }, w.sources);
  assert.deepEqual(reused, { ok: false, reason: "run-changed" });
  w.runs = [{ ...A, native: { incarnation: "inc-2" } }];
  assert.deepEqual(await awaitLiveRun(KEY, proof, async () => 1, w.sources), { ok: false, reason: "run-changed" });
  w.runs = [];
  assert.deepEqual(await awaitLiveRun(KEY, proof, async () => 1, w.sources), { ok: false, reason: "run-not-live" });
  assert.deepEqual(await proveLiveRun(KEY, pin(A, { startTime: 999 }), world([A]).sources), { ok: false, reason: "run-changed" });
});

test("title collision: two independently observed same-title runs select the requested one", async () => {
  const { proveLiveRun, resolveLiveRun } = api();
  const w = world([B, A]);
  const a = await proveLiveRun(KEY, pin(A), w.sources), b = await proveLiveRun(KEY, pin(B), w.sources);
  assert.equal(a.ok && b.ok, true);
  assert.notEqual(a.runId, b.runId);
  assert.equal((await resolveLiveRun(KEY, a.runId, w.sources)).tuple.launchId, "launch-aaaa");
  assert.equal((await resolveLiveRun(KEY, b.runId, w.sources)).tuple.launchId, "launch-bbbb");
  assert.equal((await resolveLiveRun(KEY, a.runId, w.sources)).tuple.title, undefined, "title is never run evidence");
  w.runs = [B];
  assert.deepEqual(await resolveLiveRun(KEY, a.runId, w.sources), { ok: false, reason: "unknown-run" });
  assert.deepEqual(await resolveLiveRun(KEY, a.runId, world([A], { complete: false }).sources), { ok: false, reason: "run-not-live" });
});

test("conflicting claims for one execution and sparse inventories are refused", async () => {
  const { resolveRun } = api();
  const id = (await mod.proveLiveRun(KEY, pin(A), world([A]).sources)).runId;
  assert.deepEqual(resolveRun(KEY, id, [pin(A), pin(A, { providerThread: "provider-thread-z" })]), { ok: false, reason: "ambiguous-run" });
  assert.deepEqual(resolveRun(KEY, id, [pin(A), pin(B, { sid: pin(A).sid })]), { ok: false, reason: "ambiguous-run" });
  assert.deepEqual(resolveRun(KEY, id, [pin(A), pin(B, { launchId: "launch-aaaa" })]), { ok: false, reason: "ambiguous-run" });
  assert.deepEqual(resolveRun(KEY, id, [pin(A), pin(A)]), { ok: false, reason: "ambiguous-run" });
  const sparse = [pin(A)]; sparse.length = 2;
  assert.deepEqual(resolveRun(KEY, id, sparse), { ok: false, reason: "malformed-evidence" });
  assert.deepEqual(resolveRun(KEY, id, "not-an-array"), { ok: false, reason: "malformed-evidence" });
  assert.equal(resolveRun(KEY, id, [pin(B), pin(A)]).tuple.launchId, "launch-aaaa", "two distinct runs resolve");
  assert.deepEqual(resolveRun(KEY, id, [pin(A, { generation: "gen-2" })]), { ok: false, reason: "unknown-run" });
  assert.deepEqual(resolveRun(KEY, id, [{ ...pin(A), title: "fix bug" }]), { ok: false, reason: "malformed-evidence" });
});

test("malformed run ids, evidence and weak keys are refused without throwing", async () => {
  const { resolveRun, proveLiveRun } = api();
  const id = (await proveLiveRun(KEY, pin(A), world([A]).sources)).runId;
  const evil = "run_" + "\u00e9".repeat(43);
  assert.equal(evil.length, id.length);
  for (const bad of [evil, "run_forged", 7, id + "x"])
    assert.deepEqual(resolveRun(KEY, bad, [pin(A)]), { ok: false, reason: "malformed-evidence" }, String(bad));
  for (const bad of [{ pid: 0 }, { pid: 1.5 }, { startTime: -1 }, { sid: "" }, { generation: " " }, { launchId: "a\nb" }, { providerThread: 7 }, { title: "x" }])
    assert.deepEqual(await proveLiveRun(KEY, pin(A, bad), world([A]).sources), { ok: false, reason: "malformed-evidence" }, JSON.stringify(bad));
  await assert.rejects(() => proveLiveRun(Buffer.alloc(16), pin(A), world([A]).sources), /key/);
});

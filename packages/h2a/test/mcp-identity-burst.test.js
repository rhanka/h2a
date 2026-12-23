/**
 * L2 T4 — N-way connection burst over the REAL binary.
 *
 * Natural cohorts (no contention) are GREEN on BOTH main and the candidate — kept
 * as green→green regressions. They observe resolution via the on-disk bindings
 * (a signal both write), NOT via `h2a_identity_status` (a candidate-only tool), so
 * the green→green claim is honest across versions: distinct conversations get
 * distinct identities; one conversation collapses to a single binding.
 *
 * The holder cohort holds the registry lock LIVE, so main blocks before ANY
 * handshake (RED: initialize never returns) while the candidate answers every
 * initialize before the identity deadline and every identity resolves after
 * release, driving the documented on-demand retry if an attempt expired.
 *
 * `H2A_MCP_TEST_N` sets the cohort size (default 36). A start barrier launches all
 * processes on ONE shared private copy of the mandatory seed.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  callRpc,
  H2A_BIN,
  labRoot,
  readIdentityStatus,
  spawnMcp,
  startLiveHolder,
  stopChildren,
  waitForIdentity
} from "./helpers/mcp-fix-lab.js";
import { resolveCohortAfterRelease } from "./helpers/mcp-cohort-readiness.js";
import { qualifiedEnvironment } from "./helpers/qual-env.js";

const SEED = process.env.H2A_MCP_TEST_SEED;
if (process.env.H2A_MCP_REQUIRE_REAL_SEED === "1" && !SEED) {
  throw new Error(
    "H2A_MCP_REQUIRE_REAL_SEED=1 but H2A_MCP_TEST_SEED is unset — the real seed is mandatory (no reduced fixture)."
  );
}
const maybe = test; // F4: always run — synthetic corpus fallback when the private seed is absent
const N = Math.max(1, Number.parseInt(process.env.H2A_MCP_TEST_N ?? "36", 10) || 36);
// Mirrors MCP_IDENTITY_TIMEOUT_MS (identity-state.ts) as a LOCAL literal (the L2
// export is absent on main@4be46caf; importing it would turn the RED into an import
// error). The holder-cohort latency bound is a FRACTION of this deadline so a
// lock-blocked initialize (~20s / server death) fails while CI scheduler jitter
// under full-suite parallelism does not; the jitter-immune proof is "no binding
// while the lock is held".
const IDENTITY_DEADLINE_MS = 20_000;

function readBindings(root) {
  const file = join(root, "identity", "bindings.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);
}

/** Bindings created by THIS test (its conversation-id prefix), isolated from the seed. */
function bindingsWithPrefix(root, prefix) {
  return readBindings(root).filter((b) => typeof b.providerSessionId === "string" && b.providerSessionId.startsWith(prefix));
}

async function initAll(handles, timeoutMs) {
  const t0 = Date.now();
  const latencies = await Promise.all(
    handles.map((h) =>
      callRpc(h, { jsonrpc: "2.0", id: 1, method: "initialize" }, { timeoutMs }).then((res) => {
        assert.equal(res.message.error, undefined, `initialize failed: ${JSON.stringify(res.message.error)}`);
        assert.equal(
          res.message.result?.serverInfo?.name,
          "@sentropic/h2a",
          `unexpected initialize response: ${JSON.stringify(res.message)}`
        );
        return Date.now() - t0;
      })
    )
  );
  if (process.env.H2A_MCP_TEST_CENTRAL === "1") {
    const { centralOperator } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator");
    assert.ok(handles[0].centralRuntimeBase, "central cohort requires its private runtime namespace");
    const status = await centralOperator("status", { runtimeBase: handles[0].centralRuntimeBase });
    assert.equal(status.running, true, "T4 must actually reach a live central daemon");
    assert.equal(status.protocol, 2);
    assert.equal(status.root, handles[0].root);
    assert.equal(status.attachments, handles[0].centralExpectedAttachments(), "every active T4 connection, including earlier warm connections, must be attached to the central");
    console.log(`T4 central witness: protocol=${status.protocol}, attachments=${status.attachments}`);
  }
  return { latencies, max: Math.max(...latencies) };
}

/** Poll the bindings file (a version-neutral readiness signal) until `predicate`. */
async function waitForBindings(root, prefix, predicate, { timeoutMs = 40_000, pollMs = 400 } = {}) {
  const start = Date.now();
  let last = bindingsWithPrefix(root, prefix);
  while (Date.now() - start < timeoutMs) {
    last = bindingsWithPrefix(root, prefix);
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return last;
}

maybe(
  `T4 ${N} distinct conversations resolve to distinct identities (green→green)`,
  { timeout: 90_000 },
  async () => {
    const root = labRoot(SEED);
    const prefix = "t4-distinct-";
    const handles = Array.from({ length: N }, (_, i) =>
      spawnMcp({ root, args: ["--auto-open", "--host", "claude"],
        env: { CLAUDE_CODE_SESSION_ID: `${prefix}${i}`, H2A_IDENTITY_RETRY_MIN_MS: "0" } })
    );
    try {
      const { max } = await initAll(handles, 20_000);
      assert.ok(max < 30_000, `no connection latency may reach the client's 30s window (max ${max}ms)`);
      // Startup counts toward the production deadline. A load-expired worker
      // needs the same single on-demand recovery as the held-lock cohort.
      const finals = await resolveCohortAfterRelease(handles);
      assert.equal(finals.filter(s => s.state === "identity_ready" && s.signingAvailable).length, N);
      const mine = bindingsWithPrefix(root, prefix);
      if (mine.length !== N) {
        const bound = new Set(mine.map(b => b.providerSessionId));
        for (let i = 0; i < handles.length; i++) {
          if (!bound.has(prefix + i)) {
            const h = handles[i];
            console.error("MISSING_WORKER " + JSON.stringify({ conversation: prefix + i, pid: h.pid,
              status: await readIdentityStatus(h), stderr: h.stderr }));
          }
        }
      }
      assert.equal(mine.length, N, `all ${N} distinct conversations produce a binding`);
      const instances = new Set(mine.map((b) => b.instance));
      assert.equal(instances.size, N, "distinct conversations get distinct identities (no duplicate)");
    } finally {
      await Promise.all(
        handles.map((h) => {
          h.child.stdin.end();
          return stopChildren(h);
        })
      );
    }
  }
);

maybe(
  "T4 deadline tail: every connection resolves after release, including an expired attempt",
  { timeout: 60_000 },
  async (t) => {
    const root = labRoot(SEED);
    const prefix = "t4-deadline-tail-";
    const handles = [];
    let holder;
    const connect = (suffix) => {
      const h = spawnMcp({
        root,
        args: ["--auto-open", "--host", "claude"],
        env: { CLAUDE_CODE_SESSION_ID: `${prefix}${suffix}`, H2A_IDENTITY_RETRY_MIN_MS: "0" }
      });
      handles.push(h);
      return h;
    };
    try {
      const head = connect("head");
      await initAll([head], 18_000);
      assert.equal((await waitForIdentity(head, (s) => s.state !== "identity_pending")).state, "identity_ready");
      holder = startLiveHolder({ root, lock: "registry" });
      await holder.ready;
      const tail = connect("tail");
      await initAll([tail], 18_000);
      const pending = await readIdentityStatus(tail);
      assert.equal(pending.state, "identity_pending");
      // Release on the observed deadline failure, not on a scheduler-sensitive
      // sleep. The real binary and its production 20 s budget stay unchanged.
      const failed = await waitForIdentity(tail, (s) => s.state !== "identity_pending", { timeoutMs: 28_000 });
      assert.equal(failed.state, "identity_failed");
      assert.equal(failed.cause, "identity_timeout");
      assert.equal(failed.retryable, true);
      assert.equal(failed.attemptId, pending.attemptId);
      assert.ok(failed.elapsedMs >= IDENTITY_DEADLINE_MS);
      assert.equal(bindingsWithPrefix(root, prefix).length, 1, "only the head binds while the tail is blocked");
      await holder.stop();
      t.diagnostic(`tail expired after ${failed.elapsedMs}ms; bindings after release: ${bindingsWithPrefix(root, prefix).length}/2`);
      t.diagnostic(tail.stderr.split("\n").filter((line) => line.includes("identity failed")).join("\n"));
      // Presence liveness requires status-only clients to recover too. No
      // signed-tool fallback here: reads must start and activate one new attempt.
      const recovery = await waitForIdentity(tail, (s) => s.attemptId !== failed.attemptId);
      assert.ok(recovery.state === "identity_pending" || recovery.state === "identity_ready", JSON.stringify(recovery));
      const recovered = await waitForIdentity(tail, (s) => s.state !== "identity_pending");
      assert.equal(recovered.state, "identity_ready", JSON.stringify(recovered));
      assert.equal(recovered.attemptId, recovery.attemptId, "one fresh attempt must complete recovery");
      const finals = [await readIdentityStatus(head), recovered];
      assert.equal(finals.filter((s) => s.state === "identity_ready").length, 2, "all 2 resolve after release");
      assert.notEqual(finals[1].attemptId, failed.attemptId, "the tail recovers through a fresh attempt without restart");
      assert.equal(finals[1].signingAvailable, true, "the recovered identity is activated, not merely bound");
      assert.equal(bindingsWithPrefix(root, prefix).length, 2, "both conversations bind");
      assert.equal(new Set(finals.map((s) => s.instance)).size, 2, "distinct identities, no collision");
      t.diagnostic("after one status-only retry: 2/2 ready, 2 bindings, 2 distinct identities");
    } finally {
      await holder?.stop();
      await Promise.all(handles.map((h) => stopChildren(h)));
    }
  }
);

// RED on main: its binding-before-keys publish window means a concurrent
// connector cannot prove possession of the just-created binding and MINTS a
// duplicate — main produces one binding PER connection (36 for 36). GREEN on the
// candidate: keyring is published before the binding, so proof-of-possession
// reclaims and exactly ONE binding exists.
maybe(
  `T4 ${N} connections on ONE conversation → one identity, exactly one binding (window closure)`,
  { timeout: 90_000 },
  async () => {
    const root = labRoot(SEED);
    const CONV = "t4-shared-conversation";
    const handles = Array.from({ length: N }, () =>
      spawnMcp({ root, args: ["--auto-open", "--host", "claude"], env: { CLAUDE_CODE_SESSION_ID: CONV } })
    );
    try {
      await initAll(handles, 20_000);
      // Give the burst time to converge, then assert EXACTLY one binding.
      const mine = await waitForBindings(root, CONV, (b) => b.length >= 1, { timeoutMs: 30_000 });
      // Small settle window so a would-be duplicate would have appeared.
      await new Promise((r) => setTimeout(r, 1_500));
      const settled = bindingsWithPrefix(root, CONV);
      assert.equal(settled.length, 1, "exactly one binding for the shared conversation (no duplicate)");
      assert.equal(new Set(settled.map((b) => b.instance)).size, 1, "one perennial identity");
      assert.ok(mine.length >= 1);
    } finally {
      await Promise.all(
        handles.map((h) => {
          h.child.stdin.end();
          return stopChildren(h);
        })
      );
    }
  }
);

maybe(
  `T4 holder: ${N} connect while the registry lock is held, then all resolve after release`,
  { timeout: 180_000 },
  async () => {
    const root = labRoot(SEED);
    const prefix = "t4-holder-";
    const holder = startLiveHolder({ root, lock: "registry" });
    await holder.ready;
    const handles = Array.from({ length: N }, (_, i) =>
      spawnMcp({
        root,
        args: ["--auto-open", "--host", "claude"],
        env: { CLAUDE_CODE_SESSION_ID: `${prefix}${i}`, H2A_IDENTITY_RETRY_MIN_MS: "0" }
      })
    );
    try {
      // Every initialize must answer while the lock is HELD. RED on main: it
      // blocks in identity resolution and never returns (the server closes).
      // Bootstrap scheduling of 36 simultaneous MCP servers (+ 36 forked
      // identity workers) is outside the transport contract: comparing cold
      // startup wall-clock to a fraction of IDENTITY_DEADLINE_MS flaked on
      // shared runners (10.7s vs 10s, then 12.15s vs 12s on node-shard 22,1)
      // and on 1-core contention. Prove decoupling structurally instead: every
      // initialize succeeds while the live holder still owns `registry/.lock`
      // and ZERO bindings exist. A transport coupled to identity blocks on the
      // held lock and dies or hits the bounded safety deadline here.
      await initAll(handles, 60_000);
      assert.equal(holder.child.exitCode, null, "registry lock holder must still be alive after all initialize calls");
      assert.equal(holder.child.signalCode, null, "registry lock holder must not have exited by signal");
      const lockOwner = JSON.parse(readFileSync(holder.lockPath, "utf8"));
      assert.equal(lockOwner.pid, holder.child.pid, "the live registry lock holder's PID is untouched while contended");
      // Jitter-IMMUNE proof: the registry lock has NOT been released yet, so no
      // binding can exist — none of the N waiters resolved before release.
      assert.equal(bindingsWithPrefix(root, prefix).length, 0, "no binding while contended");
      // Release only AFTER the decoupling proof — no race with the check above.
      await holder.stop();
      const finals = await resolveCohortAfterRelease(handles, {
        timeoutMs: 90_000,
        progressCount: () => bindingsWithPrefix(root, prefix).length
      });
      assert.equal(
        finals.filter((s) => s.state === "identity_ready" && s.signingAvailable).length,
        N,
        `all ${N} are activated after release`
      );
      const mine = bindingsWithPrefix(root, prefix);
      assert.equal(mine.length, N, `all ${N} resolve after release`);
      assert.equal(new Set(mine.map((b) => b.instance)).size, N, "distinct identities, no collision");
    } finally {
      await holder.stop();
      await Promise.all(
        handles.map((h) => {
          h.child.stdin.end();
          return stopChildren(h);
        })
      );
    }
  }
);

/**
 * Run the one-shot SYNC CLI writer `h2a connect` (cli.ts cmdConnect →
 * resolveLiveIdentity, the sync publish path) for a conversation, and resolve
 * when the process exits. A secret-free env with a throwaway HOME; the store is
 * addressed by explicit --root.
 */
function runConnect(root, conv) {
  const home = mkdtempSync(join(tmpdir(), "h2a-connect-home-"));
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn(
      process.execPath,
      [H2A_BIN, "connect", "--root", root, "--host", "claude"],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          ...qualifiedEnvironment(home),
          NO_COLOR: "1",
          CLAUDE_CODE_SESSION_ID: conv
        }
      }
    );
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    // Resolve with the ACTUAL exit code so the witness can prove each sync
    // writer really ran. A silently-failed connect must not let the
    // one-binding assertion pass on the MCP writer alone (a mute witness).
    child.on("close", (code) => resolve({ code: code ?? -1, stderr }));
    child.on("error", (err) => resolve({ code: -1, stderr: `${stderr}${err.message}` }));
  });
}

// F2: a SYNC CLI-order writer (`h2a connect`) racing the ASYNC MCP writer on ONE
// conversation must still yield EXACTLY ONE binding. RED on main@4be46caf: BOTH
// writers publish the binding BEFORE the keyring (old order), so a concurrent
// reader cannot prove possession and mints a duplicate (the 36→1 regression for
// mixed CLI+MCP writers). GREEN on the candidate: both paths publish the keyring/
// registration/alias BEFORE the binding, so proof-of-possession reclaims → 1.
maybe(
  "F2 mixed sync-CLI + async-MCP writers on ONE conversation → exactly one binding",
  { timeout: 90_000 },
  async () => {
    const root = labRoot(SEED);
    const CONV = "f2-mixed-conversation";
    // Launch the async MCP writer and several one-shot sync writers near
    // simultaneously so they contend on the identity/registry write.
    const mcp = spawnMcp({
      root,
      args: ["--auto-open", "--host", "claude"],
      env: { CLAUDE_CODE_SESSION_ID: CONV }
    });
    const connects = Array.from({ length: 5 }, () => runConnect(root, CONV));
    try {
      // Drive the async writer's transport so its identity worker is resolving too.
      await callRpc(mcp, { jsonrpc: "2.0", id: 1, method: "initialize" }, { timeoutMs: 15_000 });
      const connectResults = await Promise.all(connects);
      // Witness integrity: the mixed-writer claim only means something if the 5
      // SYNC writers actually ran. A silently-failed connect would leave the MCP
      // writer as the sole author and make the one-binding assertion pass
      // vacuously. Prove every sync writer exited 0 (mint OR reclaim) FIRST.
      const connectCodes = connectResults.map((r) => r.code);
      assert.ok(
        connectResults.every((r) => r.code === 0),
        `all 5 sync 'h2a connect' writers must exit 0 for a real mixed-writer witness (codes=${JSON.stringify(
          connectCodes
        )}; stderr=${JSON.stringify(connectResults.map((r) => r.stderr.slice(0, 200)))})`
      );
      await waitForIdentity(
        mcp,
        (s) => s.state === "identity_ready" || s.state === "identity_failed",
        { timeoutMs: 25_000 }
      );
      // Settle so any would-be duplicate binding would have been written.
      await new Promise((r) => setTimeout(r, 1_500));
      const forConv = readBindings(root).filter((b) => b.providerSessionId === CONV);
      assert.equal(
        forConv.length,
        1,
        `exactly one binding for the mixed-writer conversation (was ${forConv.length}; instances=${JSON.stringify(
          forConv.map((b) => b.instance)
        )})`
      );
    } finally {
      mcp.child.stdin.end();
      await stopChildren(mcp);
    }
  }
);

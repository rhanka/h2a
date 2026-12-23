import assert from "node:assert/strict";
import test from "node:test";

import {
  askRunnerAuthority,
  denyAllRunnerAuthority,
  revokeSessionShare
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// R4-e (BRIEF r4 §8, §10): the native effect boundary asks a runner-authority
// check in the same synchronous turn as the dispatch. Until lane B wires the
// real check, the interface is served by a stub that FAILS CLOSED: no checker
// wired, a checker that throws, and a checker that answers nothing all deny.
// Nothing here reaches a real broker or a real workstation agent.

const REQUEST = {
  sid: "n-r4e-session",
  generation: "gen-r4e",
  incarnation: "inc-r4e",
  operation: "term.in"
};

test("R4-e runner authority: no checker wired denies everything", () => {
  assert.deepEqual(denyAllRunnerAuthority(REQUEST), {
    allowed: false,
    reason: "no-runner-authority"
  });
  assert.deepEqual(askRunnerAuthority(undefined, REQUEST), {
    allowed: false,
    reason: "no-runner-authority"
  });
});

test("R4-e runner authority: a checker that throws denies", () => {
  const decision = askRunnerAuthority(() => {
    throw new Error("the native authority is gone");
  }, REQUEST);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "runner-authority-unavailable");
});

test("R4-e runner authority: a checker that answers nothing denies", () => {
  const decision = askRunnerAuthority(() => undefined, REQUEST);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "runner-authority-unavailable");
});

test("R4-e runner authority: an explicit denial keeps its own reason", () => {
  const decision = askRunnerAuthority(() => ({ allowed: false, reason: "runner-authority-denied" }), REQUEST);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "runner-authority-denied");
});

test("R4-e runner authority: only an explicit allow authorizes", () => {
  assert.deepEqual(askRunnerAuthority(() => ({ allowed: true }), REQUEST), { allowed: true });
  // A truthy look-alike is not an allow.
  assert.equal(askRunnerAuthority(() => ({ allowed: "yes" }), REQUEST).allowed, false);
});

test("R4-e facet: revokeSessionShare is exported for lane B's fresh `up`", () => {
  // The verb `off` already runs it; `up` must be able to call the same
  // function rather than reach into the store directly.
  assert.equal(typeof revokeSessionShare, "function");
});

/**
 * Storm 3 — H2A_IDENTITY_WORKER=off is the kill switch.
 *
 * When a central's identity workers are the thing that hurts (a storm, an
 * exhausted box), the operator needs a switch that stops the forks themselves,
 * not one that makes each fork fail later: a worker that is refused at spawn
 * time costs nothing, a worker that runs and times out costs a V8 heap for the
 * whole identity budget.
 *
 * What is pinned here, on the real controller (with a worker double, so nothing
 * touches a live store):
 *   - `off` means NO fork at all, ever, on start() as well as on a retry();
 *   - the connection reports a typed, READABLE state — `identity_disabled` with
 *     a reason — instead of pretending identity is ready or timing out;
 *   - the refusal is an explicit, non-retryable answer, so a client can say why;
 *   - every other value keeps the normal behaviour.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createIdentityController,
  identityWorkerDisabled
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/identity-state";

const REQUEST = { root: "/nonexistent/identity-worker-kill-switch", host: "claude", cwd: "/tmp" };

/** A controller whose forks are visible: the double records every spawn. */
function harness(env) {
  const spawns = [];
  const controller = createIdentityController({
    request: REQUEST,
    env,
    activate: () => ({ ok: true, sessionId: "s" }),
    spawnWorker: () => {
      spawns.push(1);
      return {
        onPhase() {}, onObservation() {}, onError() {}, onExitWithoutResult() {}, onResolved() {},
        cancel() {}
      };
    }
  });
  return { controller, spawns };
}

test("H2A_IDENTITY_WORKER=off forks no worker at all, on start and on retry", async () => {
  for (const value of ["off", "OFF", " off ", "0", "false", "no"]) {
    const { controller, spawns } = harness({ H2A_IDENTITY_WORKER: value });
    controller.start();
    controller.retry();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(spawns, [], `H2A_IDENTITY_WORKER=${JSON.stringify(value)} must never fork`);
  }
});

test("the disabled state says so, with a reason a client can print", () => {
  const { controller } = harness({ H2A_IDENTITY_WORKER: "off" });
  controller.start();
  const status = controller.status();
  assert.equal(status.state, "identity_disabled", "no worker was started, so identity is disabled");
  assert.equal(status.reason, "identity_worker_off", "the reason is typed, not a free-form message");
  assert.match(status.message, /H2A_IDENTITY_WORKER/, "the message names the switch that did it");
  assert.equal(status.retryable, false, "an operator switch is not a transient failure");
});

test("the switch is readable without an env object, and every other value is inert", () => {
  assert.equal(identityWorkerDisabled({ H2A_IDENTITY_WORKER: "off" }), true);
  assert.equal(identityWorkerDisabled({ H2A_IDENTITY_WORKER: "1" }), false);
  assert.equal(identityWorkerDisabled({ H2A_IDENTITY_WORKER: "on" }), false);
  assert.equal(identityWorkerDisabled({}), false);
  assert.equal(identityWorkerDisabled(undefined), false);
});

test("without the switch the controller still forks, and starts pending", async () => {
  const { controller, spawns } = harness({});
  controller.start();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(spawns.length, 1, "a normal start forks exactly one worker");
  assert.equal(controller.status().state, "identity_pending");
});

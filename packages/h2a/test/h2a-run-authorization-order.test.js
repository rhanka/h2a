/**
 * B4 (bridge re-registration): `h2a_run` must answer a refusing delegation
 * BEFORE it reports a launch-name conflict.
 *
 * Field bug (swarm, 06/12 15:30): after the conductor's presence was swept the
 * delegation check refused (correctly — no live conductor), but the launcher
 * answered first, with a bare `launch_arguments_conflict` for the same name and
 * a different prompt. The operator saw a name collision and never learned that
 * the real blocker was the missing conductor, so the session was "repaired" by
 * renaming it — which still refused, one step later.
 *
 * These cases pin the order and the message: the authorization verdict is the
 * first answer whenever it refuses, and a name conflict always names both
 * launches so an identical retry is distinguishable from a changed request.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createH2aRunLauncher } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/agent-launch";

const request = {
  name: "worker",
  profile: "vibe",
  workspace: process.cwd(),
  prompt: "one brief",
  background: true,
  gateway: "off",
  headless: true,
  h2aSidecar: false
};

const REFUSAL = "not the workspace conductor";

test("a refusing authorization answers before any launch-name conflict", async () => {
  let launches = 0;
  const launched = [];
  const launch = createH2aRunLauncher(
    async (req) => {
      launches++;
      launched.push(req.prompt);
      return { state: "started", launchId: req.name };
    },
    49_000,
    undefined,
    undefined,
    () => {
      throw new Error(REFUSAL);
    }
  );

  await launch(request);
  // Authorization interrupts: the executor is never asked and the caller gets
  // the authorization verdict, which the launcher reports as a refused launch.
  const interrupted = await launch({ ...request, prompt: "another brief" });
  assert.equal(interrupted.state, "not-started");
  assert.match(interrupted.error, new RegExp(REFUSAL));
  assert.doesNotMatch(interrupted.error, /launch_arguments_conflict/);
  assert.equal(launches, 0, "an unauthorized request never reaches the executor");
  assert.deepEqual(launched, []);
});

test("an authorized delegation launches, and a changed prompt names both launches", async () => {
  const launch = createH2aRunLauncher(async (req) => ({ state: "started", launchId: req.name }));
  const first = await launch(request);
  assert.equal(first.state, "started");

  const conflict = await launch({ ...request, prompt: "a different brief" });
  assert.equal(conflict.state, "not-started");
  assert.equal(conflict.code, "launch_arguments_conflict");
  // The message names the launch and both briefs, so the operator can tell an
  // identical retry from a changed request without guessing.
  assert.match(conflict.error, /launch_arguments_conflict/);
  assert.match(conflict.error, /launch worker/);
  assert.match(conflict.error, /one brief/);
  assert.match(conflict.error, /a different brief/);
  assert.match(conflict.error, /changed: (?:name, )?prompt/);

  // Idempotent: the identical request is answered from the remembered launch.
  assert.deepEqual(await launch(request), first);
});

test("an interruption that only refuses later leaves the same-name conflict to name the launch", async () => {
  // The vibe headless executor answers an unauthorized run from its own verdict,
  // so the launcher must delegate the decision, not the wording: whatever the
  // executor refuses with is what the operator reads.
  const refusing = { state: "not-started", code: "vibe-headless-refused", error: REFUSAL };
  const launch = createH2aRunLauncher(async () => refusing);
  assert.deepEqual(await launch(request), refusing);
  const conflict = await launch({ ...request, prompt: "a different brief" });
  assert.equal(conflict.code, "launch_arguments_conflict");
  assert.match(conflict.error, /launch worker/);
});

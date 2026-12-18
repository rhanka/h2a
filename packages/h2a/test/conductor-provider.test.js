import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { fixtureCommit } from "./helpers/claim-history.js";

function run(t, scenario) {
  const cwd = mkdtempSync(join(tmpdir(), "provider-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  fixtureCommit(cwd);
  const harness = fileURLToPath(new URL("./helpers/provider-harness.mjs", import.meta.url));
  writeFileSync(join(cwd, "claude"), `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
process.on("message", () => {
  const args = [process.env.HARNESS, "server"];
  if (process.env.SCENARIO === "relay") args[1] = "relay";
  execFileSync(process.execPath, args, { stdio: "inherit" });
  process.disconnect();
});
process.send("running");
`, { mode: 0o700 });
  execFileSync("script", ["-qec", 'node "$HARNESS" launcher; exit $?', "/dev/null"], {
    cwd, stdio: "inherit", timeout: 15000, env: { HOME: cwd, TMPDIR: cwd, H2A_ROOT: join(cwd, "store"),
      SHELL: "/bin/bash", PATH: cwd + ":" + process.env.PATH, HARNESS: harness, SCENARIO: scenario },
  });
  return JSON.parse(readFileSync(join(cwd, "result.json"), "utf8"));
}

const linux = { skip: process.platform !== "linux" };
test("nativeShellIsNotProvider", linux, t => {
  const { shell, shellFacet, mismatch, launch, pid, leader } = run(t, "native");
  assert.equal(shellFacet, null);
  assert.equal(mismatch, null);
  assert.equal(shell, null);
  assert.ok(launch, "missing foreground provider observation");
  assert.equal(launch.agentProcessIdentity.pid, pid);
  assert.notEqual(pid, leader);
});
test("paneLeaderIsNotProvider", linux, t => {
  const { shell, launch, pid, leader } = run(t, "tmux");
  assert.equal(shell, null);
  assert.ok(launch, "missing foreground provider observation");
  assert.equal(launch.pane, "%42");
  assert.equal(launch.agentProcessIdentity.pid, pid);
  assert.notEqual(pid, leader);
});
test("directStdioParentMatchesLaunch", linux, t => {
  const { opened, claim, rows, launch, pid, server } = run(t, "native");
  assert.equal(claim.error, undefined);
  assert.equal(opened.pid, server);
  assert.ok(opened.providerEvidence, "missing direct parent evidence at open");
  assert.equal(opened.providerEvidence.agentProcessIdentity.pid, pid);
  assert.deepEqual(opened.providerEvidence.agentProcessIdentity, launch.agentProcessIdentity);
  assert.ok(opened.providerEvidence.attachmentId);
  assert.deepEqual(rows[0].providerEvidence, { ...opened.providerEvidence, attemptId: "generation-1" });
  const relay = run(t, "relay");
  assert.match(relay.claim.error, /attachment-provider-unverified/);
  assert.deepEqual(relay.rows, []);
});
test("reportedShimPidCannotProveCentralAncestry", linux, t => {
  const { opened, claim, rows } = run(t, "central");
  assert.equal(opened.providerEvidence, undefined);
  assert.equal(claim.error, "attachment-provider-unverified");
  assert.equal(claim.transport, "central");
  assert.equal(claim.changed, false);
  assert.deepEqual(rows, []);
});
test("scrubbedChildStillDenied", linux, t => {
  const { opened, claim, rows, launch } = run(t, "child");
  assert.deepEqual(launch.origin, ["CLAUDE_CODE_CHILD_SESSION"]);
  assert.equal(opened.providerEvidence, undefined);
  assert.match(claim.error, /attachment-provider-unverified|trust-caller-subagent-forbidden/);
  assert.deepEqual(rows, []);
});
test("a different signer generation cannot claim against the original open", linux, t => {
  const { opened, claim, rows } = run(t, "rotated");
  assert.equal(opened.providerEvidence.attemptId, "generation-1");
  assert.match(claim.error, /attachment-provider-unverified/);
  assert.deepEqual(rows, []);
});
test("an identity-disabled direct launch keeps the open row canonical", linux, t => {
  const { opened, canonical, liveEvidence, liveHasAttemptId, launch, pid } = run(t, "no-identity");
  assert.equal(canonical, "ok", "canonicalBytes(opened) must not throw");
  assert.ok(liveEvidence, "missing direct parent evidence at open");
  assert.equal(liveEvidence.agentProcessIdentity.pid, pid);
  assert.deepEqual(liveEvidence.agentProcessIdentity, launch.agentProcessIdentity);
  assert.equal(liveHasAttemptId, false, "an absent attemptId must not be nested as undefined");
  assert.equal(opened.providerEvidence.attemptId, undefined);
});

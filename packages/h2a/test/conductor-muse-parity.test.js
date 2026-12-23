import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { isSupportedCentralHost, SUPPORTED_CENTRAL_HOSTS } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-qualification";
import { fixtureCommit } from "./helpers/claim-history.js";

// Host casing parity (claim-central increment 3): the central admission set
// (mcp-central-qualification.ts) and the provider-evidence host set
// (h2a-runtime provider-evidence.ts HOSTS) must agree on the canonical host
// id, so host matching and central admission cannot silently diverge.
// provider-evidence.ts lists "muse" lowercase; SUPPORTED_CENTRAL_HOSTS must
// use the same canonical id.

test("central admission and provider evidence agree on the canonical muse host id", () => {
  // provider-evidence.ts matches the provider binary on basename === host
  // with HOSTS lowercase ("muse"); SUPPORTED_CENTRAL_HOSTS must use the same
  // canonical id so host matching and central admission cannot diverge.
  assert.ok(SUPPORTED_CENTRAL_HOSTS.includes("muse"),
    `SUPPORTED_CENTRAL_HOSTS must contain lowercase "muse" (provider-evidence HOSTS), got ${JSON.stringify(SUPPORTED_CENTRAL_HOSTS)}`);
  assert.ok(!SUPPORTED_CENTRAL_HOSTS.includes("Muse"),
    "the capitalized drift \"Muse\" must be gone: host matching and central admission must not diverge");
  assert.equal(isSupportedCentralHost("muse"), true);
  assert.equal(isSupportedCentralHost("Muse"), false,
    "capitalized Muse must not be admitted: the canonical id is lowercase");
  // Every other supported host keeps its canonical lowercase id.
  for (const host of ["claude", "codex", "agy", "vibe"]) {
    assert.equal(isSupportedCentralHost(host), true, `${host} must stay supported`);
  }
});

test("muse direct stdio: providerLaunch records host muse and directProvider matches; relay and central are denied", { skip: process.platform !== "linux" }, t => {
  const harness = fileURLToPath(new URL("./helpers/provider-harness.mjs", import.meta.url));
  // Each scenario gets a FRESH cwd+store (like conductor-provider.test.js):
  // sharing one store would leak the direct run's journaled claim into the
  // relay/central assertions.
  const run = (scenario) => {
    const cwd = mkdtempSync(join(tmpdir(), "muse-provider-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q"], { cwd });
    fixtureCommit(cwd);
    // A fictitious muse provider binary: same shape as the claude fixture in
    // conductor-provider.test.js, named `muse` so basename(command) === host.
    writeFileSync(join(cwd, "muse"), `#!/usr/bin/env node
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
      cwd, stdio: "inherit", timeout: 15000,
      env: { HOME: cwd, TMPDIR: cwd, H2A_ROOT: join(cwd, "store"),
        SHELL: "/bin/bash", PATH: cwd + ":" + process.env.PATH, HARNESS: harness,
        SCENARIO: scenario, PROVIDER_HOST: "muse", PROVIDER_BIN: "muse" },
    });
    return JSON.parse(readFileSync(join(cwd, "result.json"), "utf8"));
  };
  const direct = run("native");
  assert.equal(direct.claim.error, undefined, JSON.stringify(direct.claim));
  assert.ok(direct.opened.providerEvidence, "missing direct parent evidence at open");
  assert.equal(direct.opened.providerEvidence.host, "muse");
  assert.equal(direct.launch.host, "muse", "providerLaunch must record host muse");
  assert.deepEqual(direct.launch.origin, []);
  assert.equal(direct.launch.sessionClass, "human");
  assert.ok(direct.rows.length >= 1, "the muse claim must be journaled");
  assert.equal(direct.rows[0].providerEvidence.host, "muse");
  const relay = run("relay");
  assert.match(relay.claim.error, /attachment-provider-unverified/);
  assert.deepEqual(relay.rows, []);
  const central = run("central");
  assert.equal(central.opened.providerEvidence, undefined);
  assert.equal(central.claim.error, "attachment-provider-unverified");
  assert.deepEqual(central.rows, []);
});

test("muse pin: PIN_FLAG covers muse so a pinned muse resume run is readable", async () => {
  // readPinnedProviderRuns qualifies pinned runs through
  // qualifiedBuild(host, PIN_FLAG[host], build). Without a muse entry the
  // mode is undefined and a pinned muse run can never be read back.
  const src = readFileSync(fileURLToPath(new URL("../../h2a-runtime/src/provider-evidence.ts", import.meta.url)), "utf8");
  const pinFlag = /const PIN_FLAG[^=]*= \{([^}]*)\}/.exec(src)?.[1] ?? "";
  assert.match(pinFlag, /muse\s*:\s*"resume"/,
    "PIN_FLAG must cover muse (muse resume <uuid> leads the argv like codex, agent-launch-args.ts)");
});

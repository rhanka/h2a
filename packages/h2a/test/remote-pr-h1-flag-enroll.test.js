import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Command } from "commander";
import {
  isRemoteControlEnabled,
  isRemoteControlKilledByEnv,
  REMOTE_CONTROL_GATED_VERBS,
  REMOTE_CONTROL_VERBS,
  runRemoteControlVerb
} from "../dist/runtime/remote-agent/index.js";
import { resolveRemoteControlEnabled } from "../dist/runtime/remote-agent/flag.js";
import { registerClusterCommand } from "../../h2a-runtime/dist/sentropic/cluster-registry.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function collectTsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) collectTsFiles(full, out);
    else if (name.endsWith(".ts") || name.endsWith(".js") || name.endsWith(".mjs")) out.push(full);
  }
  return out;
}

test("PR-H1 R1 flag resolver: default-on for unset/empty/1, off for explicit off/unknown, H2A_REMOTE_OFF wins", () => {
  for (const env of [{}, { H2A_REMOTE_CONTROL: "" }, { H2A_REMOTE_CONTROL: "   " }, { H2A_REMOTE_CONTROL: "1" }]) {
    assert.equal(isRemoteControlEnabled(env), true, `expected enabled for ${JSON.stringify(env)}`);
  }
  for (const val of ["0", "false", "FALSE", "off", "no", "disabled", "true", "yes", "unknown"]) {
    assert.equal(isRemoteControlEnabled({ H2A_REMOTE_CONTROL: val }), false, `expected disabled for ${val}`);
  }
  assert.equal(resolveRemoteControlEnabled({ H2A_REMOTE_CONTROL: "1", H2A_REMOTE_OFF: "1" }), false);
  assert.equal(isRemoteControlEnabled({ H2A_REMOTE_CONTROL: "1", H2A_REMOTE_OFF: "1" }), true);
  assert.equal(isRemoteControlKilledByEnv({ H2A_REMOTE_OFF: "1" }), true);
  assert.equal(isRemoteControlKilledByEnv({ H2A_REMOTE_OFF: "0" }), false);
});

test("PR-H1: remote enrol/enroll verbs are removed from REMOTE_CONTROL_VERBS and rejected", () => {
  assert.equal(REMOTE_CONTROL_VERBS.includes("enrol"), false);
  assert.equal(REMOTE_CONTROL_VERBS.includes("enroll"), false);
  assert.equal(REMOTE_CONTROL_GATED_VERBS.includes("enrol"), false);
  assert.equal(REMOTE_CONTROL_GATED_VERBS.includes("enroll"), false);
  for (const verb of ["enrol", "enroll"]) {
    const res = runRemoteControlVerb(verb, { root: "/nonexistent", env: {} });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "unknown-subcommand");
  }
});

test("PR-H1: single cluster enroll verb routes args through cluster-mesh consent/enroll-cli", async () => {
  const runEnroll = async (args, env = {}) => {
    const out = [];
    const err = [];
    let code = 0;
    const program = new Command();
    program.exitOverride();
    registerClusterCommand(program, {
      path: join(REPO_ROOT, "tmp", "nonexistent-cluster-registry.json"),
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      setExitCode: (c) => {
        code = c;
      },
      sentropic: { env }
    });
    await program.parseAsync(["node", "h2a", "cluster", "enroll", ...args]);
    return { out: out.join(""), err: err.join(""), code };
  };

  const help = await runEnroll(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /h2a cluster enroll/);

  const badProfile = await runEnroll(["--profile", "http://insecure.example/p.json", "--sha256", "a".repeat(64)]);
  assert.equal(badProfile.code, 1);
  assert.match(badProfile.err, /https:\/\//);

  const incomplete = await runEnroll(["--profile", "https://remote.example/p.json"]);
  assert.equal(incomplete.code, 1);
  assert.match(incomplete.err, /together/);

  const disabled = await runEnroll(
    ["--preprod", "preprod-1", "--profile", "https://remote.example/p.json", "--sha256", "a".repeat(64)],
    { H2A_REMOTE_CONTROL: "0" }
  );
  assert.equal(disabled.code, 1);
  assert.match(disabled.err, /disabled/i);

  const valid = await runEnroll([
    "--preprod",
    "preprod-1",
    "--profile",
    "https://remote.example/p.json",
    "--sha256",
    "A".repeat(64)
  ]);
  assert.equal(valid.code, 1);
  assert.match(valid.out, /no QR code/i);
  assert.match(valid.out, /view and control/i);
  assert.match(valid.out, /--preprod preprod-1 --profile https:\/\/remote\.example\/p\.json --sha256 a{64}/);
  assert.match(valid.err, /PR-H2/);
});

test("PR-H1 C5 guard: zero imports of @sentropic/cluster-mesh/workstation/enrolment-client in src", () => {
  const roots = [
    join(REPO_ROOT, "packages", "h2a", "src"),
    join(REPO_ROOT, "packages", "h2a-runtime", "src")
  ];
  const offenders = [];
  for (const r of roots) {
    for (const file of collectTsFiles(r)) {
      if (readFileSync(file, "utf8").includes("workstation/enrolment-client")) {
        offenders.push(file);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

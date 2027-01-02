import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const { Command } = createRequire(new URL("../../h2a-runtime/package.json", import.meta.url))("commander");
import {
  isRemoteControlEnabled,
  isRemoteControlKilledByEnv,
  nativeCatalogueSid,
  REMOTE_CONTROL_GATED_VERBS,
  REMOTE_CONTROL_VERBS,
  resolveShareAllowlistFilePath,
  runRemoteControlVerb,
  runRemoteControlVerbAsync,
  setShareOptIn
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { resolveRemoteControlEnabled } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/flag";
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
  assert.equal(isRemoteControlEnabled({ H2A_REMOTE_CONTROL: "1", H2A_REMOTE_OFF: "1" }), false);
  assert.equal(isRemoteControlEnabled({ H2A_REMOTE_OFF: "1" }), false);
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
  assert.match(help.out, /cluster-mesh cluster enroll/);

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
  assert.doesNotMatch(valid.out, /approval URL|plain URL/i);
  assert.match(valid.out, /view and control/i);
  assert.match(valid.out, /--preprod preprod-1 --profile https:\/\/remote\.example\/p\.json --sha256 a{64}/);
  assert.match(valid.err, /cluster-mesh cluster enroll/);
  const mesh = JSON.parse(readFileSync(join(REPO_ROOT, "packages", "h2a", "package.json"), "utf8")).dependencies["@sentropic/cluster-mesh"];
  assert.ok(valid.err.includes(`npm i -g @sentropic/cluster-mesh@${mesh}\``), "the message names the cluster-mesh version h2a depends on");
});

test("PR-H1 M2: H2A_REMOTE_OFF refuses non-status CLI verb dispatch while keeping status readable", async () => {
  const base = mkdtempSync(join(process.env.TMPDIR || join(REPO_ROOT, "tmp"), "pr-h1-m2-"));
  const root = join(base, "root");
  const configDir = join(base, "config");
  const envKilled = { HOME: base, XDG_CONFIG_HOME: configDir, H2A_REMOTE_OFF: "1" };
  try {
    for (const verb of ["up", "on", "reactivate", "revoke", "off", "down", "kill"]) {
      const res = runRemoteControlVerb(verb, { root, configDir, env: envKilled, isInteractive: true, confirm: verb });
      assert.equal(res.ok, false, `${verb} must refuse when H2A_REMOTE_OFF=1`);
      assert.equal(res.reason, "killed-by-env", `${verb} reason must be killed-by-env`);
    }
    for (const verb of ["on", "off"]) {
      const res = await runRemoteControlVerbAsync(verb, {
        root,
        configDir,
        env: envKilled,
        isInteractive: true,
        confirm: verb,
        session: nativeCatalogueSid("m2-sess")
      });
      assert.equal(res.ok, false, `async ${verb} must refuse when H2A_REMOTE_OFF=1`);
      assert.equal(res.reason, "killed-by-env", `async ${verb} reason must be killed-by-env`);
    }
    const status = runRemoteControlVerb("status", { root, configDir, env: envKilled });
    assert.equal(status.ok, true);
    assert.equal(status.kill, true);
    assert.equal(status.killByEnv, true);

    const statusFlagOff = runRemoteControlVerb("status", {
      root,
      configDir,
      env: { ...envKilled, H2A_REMOTE_CONTROL: "0" }
    });
    assert.equal(statusFlagOff.ok, false);
    assert.equal(statusFlagOff.reason, "killed-by-env");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("PR-H1 M3: setShareOptIn independently refuses on H2A_REMOTE_OFF or disabled flag without writing", () => {
  const base = mkdtempSync(join(process.env.TMPDIR || join(REPO_ROOT, "tmp"), "pr-h1-m3-"));
  const configDir = join(base, "config");
  const sid = nativeCatalogueSid("m3-sess");
  try {
    const killed = setShareOptIn({
      sid,
      hostGeneration: "gen-1",
      incarnation: "inc-1",
      configDir,
      env: { HOME: base, XDG_CONFIG_HOME: configDir, H2A_REMOTE_OFF: "1" }
    });
    assert.equal(killed.ok, false);
    assert.equal(killed.reason, "killed-by-env");
    assert.equal(existsSync(resolveShareAllowlistFilePath({ configDir })), false);

    const disabled = setShareOptIn({
      sid,
      hostGeneration: "gen-1",
      incarnation: "inc-1",
      configDir,
      env: { HOME: base, XDG_CONFIG_HOME: configDir, H2A_REMOTE_CONTROL: "0" }
    });
    assert.equal(disabled.ok, false);
    assert.equal(disabled.reason, "remote-control-disabled");
    assert.equal(existsSync(resolveShareAllowlistFilePath({ configDir })), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("PR-H1 C5 guard: only owner autostart may resolve saved enrolment paths directly", () => {
  const roots = [
    join(REPO_ROOT, "packages", "h2a", "src"),
    join(REPO_ROOT, "packages", "h2a-runtime", "src")
  ];
  const cliPath = join(roots[0], "cli.ts");
  const pathLookup = 'const { resolveEnrolmentRecordPath } = await import("@sentropic/cluster-mesh/workstation/enrolment-client");';
  const offenders = [];
  for (const r of roots) {
    for (const file of collectTsFiles(r)) {
      let source = readFileSync(file, "utf8");
      // Autostart resolves an existing pairing. Enrolment itself still routes
      // through cluster-mesh's consent CLI.
      if (file === cliPath) {
        const start = source.indexOf("\nexport async function runRemoteAutoStart(");
        const end = source.indexOf("\n}\n", start);
        if (start >= 0 && end > start) {
          source = source.slice(0, start) + source.slice(start, end).replace(pathLookup, "") + source.slice(end);
        }
      }
      if (source.includes("workstation/enrolment-client")) {
        offenders.push(file);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

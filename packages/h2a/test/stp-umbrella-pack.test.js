import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createPrivateTestDirectory } from "./helpers/native-isolation.js";

const cliPkgDir = fileURLToPath(new URL("../../cli", import.meta.url));
const cliManifestPath = join(cliPkgDir, "package.json");
const h2aManifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
const h2aBin = fileURLToPath(new URL(`../${h2aManifest.bin.h2a}`, import.meta.url));

const NPM_BIN = process.platform === "win32" ? "npm.cmd" : "npm";

function isolatedNpmEnv(root) {
  const profile = join(root, "npm-profile");
  const env = { ...process.env };
  for (const key of ["HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "TMPDIR"]) {
    env[key] = join(profile, key.toLowerCase());
    mkdirSync(env[key], { recursive: true, mode: 0o700 });
  }
  for (const key of ["npm_config_userconfig", "npm_config_globalconfig"]) {
    env[key] = join(profile, key);
    writeFileSync(env[key], "");
  }
  env.H2A_ROOT = join(profile, "h2a-store");
  env.npm_config_cache = join(profile, "cache");
  env.npm_config_ignore_scripts = "true";
  env.npm_config_offline = "true";
  env.npm_config_audit = "false";
  env.npm_config_fund = "false";
  return env;
}

function runNpm(args, cwd, env) {
  const res = spawnSync(NPM_BIN, args, { cwd, env, encoding: "utf8", timeout: 60_000 });
  assert.ifError(res.error);
  return res;
}

function runBinary(binPath, args, cwd, env) {
  const res = spawnSync(binPath, args, { cwd, env, encoding: "utf8", timeout: 15_000 });
  assert.ifError(res.error);
  return res;
}

function normalizeOutput(text) {
  return text.replaceAll("\r\n", "\n").replace(/\bsentropic\b/g, "stp");
}

function installSyntheticPlugin(projectDir, pkgName, pkgJson, cliSource) {
  const pkgDir = join(projectDir, "node_modules", ...pkgName.split("/"));
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify(pkgJson, null, 2));
  writeFileSync(join(pkgDir, "cli.mjs"), cliSource);
  return pkgDir;
}

test("packed-stp-and-sentropic-share-contract", { skip: process.platform === "win32", timeout: 120_000 }, async (t) => {
  const manifest = JSON.parse(readFileSync(cliManifestPath, "utf8"));
  assert.equal(manifest.name, "@sentropic/cli");
  assert.equal(manifest.version, "0.6.0-pre.1");
  assert.notEqual(manifest.private, true, "@sentropic/cli must not be marked private");
  assert.equal(manifest.publishConfig?.access, "public");
  assert.deepEqual(manifest.bin, { stp: "./bin/stp.mjs", sentropic: "./bin/stp.mjs" });

  const workRoot = createPrivateTestDirectory("cli1-pack-");
  t.after(() => rmSync(workRoot, { recursive: true, force: true }));

  const env = isolatedNpmEnv(workRoot);
  const packDir = join(workRoot, "tarballs");
  const isolatedProject = join(workRoot, "isolated-project");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(isolatedProject, { recursive: true });
  writeFileSync(
    join(isolatedProject, "package.json"),
    JSON.stringify({ name: "isolated-stp-consumer", version: "0.0.0", private: true, type: "module" }, null, 2),
  );

  // 1. Pack @sentropic/cli from the workspace package directory.
  const packed = runNpm(["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", packDir], cliPkgDir, env);
  assert.equal(packed.status, 0, `npm pack failed: ${packed.stderr}`);
  const receipt = JSON.parse(packed.stdout)[0];
  assert.equal(receipt.name, "@sentropic/cli");
  assert.equal(receipt.version, "0.6.0-pre.1");
  const tarballPath = join(packDir, receipt.filename);
  assert.ok(existsSync(tarballPath), `tarball must exist at ${tarballPath}`);

  // 2. Clean isolated install OUTSIDE the monorepo workspace (under worktree tmp/).
  const installed = runNpm(
    ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tarballPath],
    isolatedProject,
    env,
  );
  assert.equal(installed.status, 0, `isolated npm install failed: ${installed.stderr}`);

  const stpBin = join(isolatedProject, "node_modules", ".bin", "stp");
  const sentropicBin = join(isolatedProject, "node_modules", ".bin", "sentropic");
  assert.ok(existsSync(stpBin), "installed stp binary must exist");
  assert.ok(existsSync(sentropicBin), "installed sentropic binary must exist");

  // 3. Help contract: --help, -h, and bare invocation match identically.
  for (const args of [["--help"], ["-h"], []]) {
    const a = runBinary(stpBin, args, isolatedProject, env);
    const b = runBinary(sentropicBin, args, isolatedProject, env);
    assert.equal(a.status, 0, a.stderr);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(a.stderr, "");
    assert.equal(b.stderr, "");
    assert.equal(normalizeOutput(a.stdout), normalizeOutput(b.stdout));
    assert.match(a.stdout, /Usage:/);
    assert.match(a.stdout, /--version \| -v/);
    assert.match(a.stdout, /commands/);
  }

  // 4. Version contract: --version and -v match identically.
  for (const flag of ["--version", "-v"]) {
    const a = runBinary(stpBin, [flag], isolatedProject, env);
    const b = runBinary(sentropicBin, [flag], isolatedProject, env);
    assert.equal(a.status, 0, a.stderr);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(a.stderr, "");
    assert.equal(b.stderr, "");
    assert.equal(a.stdout, b.stdout);
    assert.equal(a.stdout.split("\n")[0], "stp 0.6.0-pre.1");
  }

  // 5. Command compatibility inventory: human and JSON views match identically.
  const invTextA = runBinary(stpBin, ["commands"], isolatedProject, env);
  const invTextB = runBinary(sentropicBin, ["commands"], isolatedProject, env);
  assert.equal(invTextA.status, 0, invTextA.stderr);
  assert.equal(invTextB.status, 0, invTextB.stderr);
  assert.equal(invTextA.stderr, "");
  assert.equal(invTextB.stderr, "");
  assert.equal(normalizeOutput(invTextA.stdout), normalizeOutput(invTextB.stdout));

  const invJsonA = runBinary(stpBin, ["commands", "--json"], isolatedProject, env);
  const invJsonB = runBinary(sentropicBin, ["commands", "--json"], isolatedProject, env);
  assert.equal(invJsonA.status, 0, invJsonA.stderr);
  assert.equal(invJsonB.status, 0, invJsonB.stderr);
  assert.equal(invJsonA.stdout, invJsonB.stdout);
  const inventory = JSON.parse(invJsonA.stdout);
  assert.equal(inventory.cliVersion, "0.6.0-pre.1");
  const byName = new Map(inventory.commands.map((c) => [c.name, c]));

  for (const name of ["commands", "app", "focus", "agent-stats", "design", "h2a", "knowledge", "remote", "track", "report"]) {
    assert.equal(byName.get(name)?.status, "implemented", `expected ${name} to be implemented`);
    assert.ok(byName.get(name)?.reason?.trim(), `expected non-empty reason for ${name}`);
  }
  for (const [name, lot] of [
    ["login", "CLI2"],
    ["logout", "CLI2"],
    ["whoami", "CLI2"],
    ["profile", "CLI2"],
    ["doctor", "CLI2"],
    ["git", "CLI3"],
    ["memory", "CLI6"],
    ["pages", "CLI6"],
  ]) {
    assert.equal(byName.get(name)?.status, "planned", `expected ${name} to be planned`);
    assert.equal(byName.get(name)?.targetLot, lot, `expected ${name} targetLot ${lot}`);
    assert.ok(byName.get(name)?.reason?.trim(), `expected non-empty reason for ${name}`);
  }
  for (const name of ["surface", "harness"]) {
    assert.equal(byName.get(name)?.status, "removed", `expected ${name} to be removed`);
    assert.ok(byName.get(name)?.reason?.trim(), `expected non-empty reason for ${name}`);
  }

  // 6. Unknown-command, planned-command, and removed-command exit behaviour match identically.
  {
    const a = runBinary(stpBin, ["bogus-command-xyz"], isolatedProject, env);
    const b = runBinary(sentropicBin, ["bogus-command-xyz"], isolatedProject, env);
    assert.equal(a.status, 1);
    assert.equal(b.status, 1);
    assert.equal(a.stdout, "");
    assert.equal(b.stdout, "");
    assert.equal(normalizeOutput(a.stderr), normalizeOutput(b.stderr));
    assert.match(a.stderr, /Unknown subcommand: bogus-command-xyz/);
    assert.match(a.stderr, /stp --help/);
  }
  {
    const a = runBinary(stpBin, ["login"], isolatedProject, env);
    const b = runBinary(sentropicBin, ["login"], isolatedProject, env);
    assert.equal(a.status, 1);
    assert.equal(b.status, 1);
    assert.equal(a.stdout, "");
    assert.equal(b.stdout, "");
    assert.equal(normalizeOutput(a.stderr), normalizeOutput(b.stderr));
    assert.match(a.stderr, /CLI2/);
    assert.match(a.stderr, /h2a sentropic login/);
  }
  {
    const a = runBinary(stpBin, ["surface", "validate", "x.json"], isolatedProject, env);
    const b = runBinary(sentropicBin, ["surface", "validate", "x.json"], isolatedProject, env);
    assert.equal(a.status, 1);
    assert.equal(b.status, 1);
    assert.equal(a.stdout, "");
    assert.equal(b.stdout, "");
    assert.equal(normalizeOutput(a.stderr), normalizeOutput(b.stderr));
    assert.match(a.stderr, /removed/i);
  }

  // 7. Historical federation behaviour: absent plugins silently skipped; report falls through.
  {
    const bareReportA = runBinary(stpBin, ["report"], isolatedProject, env);
    const bareReportB = runBinary(sentropicBin, ["report"], isolatedProject, env);
    assert.equal(bareReportA.status, 1);
    assert.equal(bareReportB.status, 1);
    assert.equal(bareReportA.stderr, bareReportB.stderr);
    assert.match(bareReportA.stderr, /Unknown subcommand: report/);
  }

  // Valid federated plugin discovered, surfaced in --help/--version, dispatches args + bare-verb alias.
  const trackDir = installSyntheticPlugin(
    isolatedProject,
    "@sentropic/track",
    { name: "@sentropic/track", version: "9.9.9-fixture", type: "module", exports: { "./cli": "./cli.mjs" } },
    `export const version = "9.9.9-fixture";\nexport async function run(argv) { console.log("TRACK_FIXTURE:" + JSON.stringify(argv)); return argv.includes("--fail") ? 17 : 0; }\n`,
  );
  try {
    const helpA = runBinary(stpBin, ["--help"], isolatedProject, env);
    const helpB = runBinary(sentropicBin, ["--help"], isolatedProject, env);
    assert.equal(helpA.status, 0, helpA.stderr);
    assert.equal(helpA.stdout, helpB.stdout);
    assert.match(helpA.stdout, /\btrack\b/);

    const verA = runBinary(stpBin, ["--version"], isolatedProject, env);
    const verB = runBinary(sentropicBin, ["--version"], isolatedProject, env);
    assert.equal(verA.status, 0, verA.stderr);
    assert.equal(verA.stdout, verB.stdout);
    assert.match(verA.stdout, /track 9\.9\.9-fixture/);

    const dispA = runBinary(stpBin, ["track", "status", "--json"], isolatedProject, env);
    const dispB = runBinary(sentropicBin, ["track", "status", "--json"], isolatedProject, env);
    assert.equal(dispA.status, 0, dispA.stderr);
    assert.equal(dispB.status, 0, dispB.stderr);
    assert.equal(dispA.stdout, 'TRACK_FIXTURE:["status","--json"]\n');
    assert.equal(dispA.stdout, dispB.stdout);

    const failA = runBinary(stpBin, ["track", "--fail"], isolatedProject, env);
    const failB = runBinary(sentropicBin, ["track", "--fail"], isolatedProject, env);
    assert.equal(failA.status, 17);
    assert.equal(failB.status, 17);

    const aliasA = runBinary(stpBin, ["report", "--csv"], isolatedProject, env);
    const aliasB = runBinary(sentropicBin, ["report", "--csv"], isolatedProject, env);
    assert.equal(aliasA.status, 0, aliasA.stderr);
    assert.equal(aliasB.status, 0, aliasB.stderr);
    assert.equal(aliasA.stdout, 'TRACK_FIXTURE:["report","--csv"]\n');
    assert.equal(aliasA.stdout, aliasB.stdout);
  } finally {
    rmSync(trackDir, { recursive: true, force: true });
  }

  // Installed-but-broken federated plugin fails loudly (never silently skipped as absent).
  const brokenDir = installSyntheticPlugin(
    isolatedProject,
    "@sentropic/design-system-skills",
    { name: "@sentropic/design-system-skills", version: "0.0.1-broken", type: "module", exports: { "./cli": "./cli.mjs" } },
    `export const run = "not-a-function";\n`,
  );
  try {
    const brokenA = runBinary(stpBin, ["--help"], isolatedProject, env);
    const brokenB = runBinary(sentropicBin, ["--help"], isolatedProject, env);
    assert.equal(brokenA.status, 1);
    assert.equal(brokenB.status, 1);
    assert.equal(brokenA.stderr, brokenB.stderr);
    assert.match(brokenA.stderr, /design/);
    assert.match(brokenA.stderr, /@sentropic\/design-system-skills\/cli/);
  } finally {
    rmSync(brokenDir, { recursive: true, force: true });
  }

  // 8. Existing h2a binary still works unchanged (including h2a sentropic login path).
  const h2aVer = spawnSync(process.execPath, [h2aBin, "--version"], { encoding: "utf8", env });
  assert.ifError(h2aVer.error);
  assert.equal(h2aVer.status, 0, h2aVer.stderr);
  assert.equal(h2aVer.stdout.trim(), h2aManifest.version);

  const h2aHelp = spawnSync(process.execPath, [h2aBin, "--help"], { encoding: "utf8", env });
  assert.ifError(h2aHelp.error);
  assert.equal(h2aHelp.status, 0, h2aHelp.stderr);
  assert.ok(h2aHelp.stdout.length > 0);

  const h2aSentropicHelp = spawnSync(process.execPath, [h2aBin, "sentropic", "--help"], { encoding: "utf8", env });
  assert.ifError(h2aSentropicHelp.error);
  assert.equal(h2aSentropicHelp.status, 0, h2aSentropicHelp.stderr);
  assert.match(h2aSentropicHelp.stdout, /\blogin\b/);
  assert.match(h2aSentropicHelp.stdout, /\blogout\b/);
  assert.match(h2aSentropicHelp.stdout, /\bstatus\b/);

  const h2aStpVer = spawnSync(process.execPath, [h2aBin, "stp", "--version"], { encoding: "utf8", env });
  assert.ifError(h2aStpVer.error);
  assert.equal(h2aStpVer.status, 0, h2aStpVer.stderr);
  assert.equal(h2aStpVer.stdout, `stp ${h2aManifest.version}\n`);
});

test("@sentropic/cli library exports preserve 0.5.0 registry, verb, and federation semantics", async () => {
  const cli = await import("../../cli/src/index.mjs");
  assert.equal(cli.CLI_VERSION, "0.6.0-pre.1");
  assert.equal(cli.FEDERATION_MANIFEST.length, 6);
  assert.deepEqual(
    cli.FEDERATION_MANIFEST.map((e) => e.name),
    ["agent-stats", "design", "h2a", "knowledge", "remote", "track"],
  );
  assert.deepEqual(cli.sentropicCliCommandIntentAdapter.parseIntent(["app", "doctor"]), {
    runnerId: "sentropic-cli",
    source: "@sentropic/cli",
    argv: ["app", "doctor"],
  });

  const reg = new cli.SubcommandRegistry();
  reg.register({ name: "alpha", summary: "Alpha cmd", version: "1.0.0", run: async () => 0 });
  assert.throws(() => reg.register({ name: "alpha", summary: "Dup", version: "1.0.0", run: async () => 0 }), cli.DuplicateSubcommandError);
  assert.throws(() => reg.register({ name: "bad name", summary: "S", version: "1.0.0", run: async () => 0 }), cli.InvalidSubcommandError);

  const verbs = new cli.VerbRegistry();
  verbs.register({ verb: "report", ownerCli: "track", ownerArgv: ["report"] });
  assert.throws(() => verbs.register({ verb: "report", ownerCli: "track", ownerArgv: ["report"] }), cli.DuplicateVerbError);

  // Absent modules silently skip; non-absence import errors fail loudly.
  const errors = [];
  await cli.loadFederatedSubcommands(reg, {
    error: (m) => errors.push(m),
    importer: async () => { throw Object.assign(new Error("missing"), { code: "ERR_MODULE_NOT_FOUND" }); },
  });
  assert.deepEqual(errors, []);
  await assert.rejects(
    () => cli.loadFederatedSubcommands(reg, {
      error: (m) => errors.push(m),
      importer: async (spec) => {
        if (spec === "@sentropic/track/cli") throw new SyntaxError("broken syntax");
        throw Object.assign(new Error("missing"), { code: "ERR_MODULE_NOT_FOUND" });
      },
    }),
    SyntaxError,
  );
  assert.ok(errors.some((m) => m.includes("track")));
});


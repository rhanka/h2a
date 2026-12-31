import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));

function clusterMeshCli() {
  let directory = dirname(fileURLToPath(import.meta.resolve("@sentropic/cluster-mesh")));
  for (;;) {
    try {
      const found = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      if (found.name === "@sentropic/cluster-mesh") return join(directory, found.bin["cluster-mesh"]);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    assert.notEqual(dirname(directory), directory, "cluster-mesh is not installed");
    directory = dirname(directory);
  }
}

test("h2a installs the cluster-mesh command and no other command of that package", () => {
  assert.deepEqual(Object.keys(manifest.bin).sort(), ["cluster-mesh", "h2a"]);
});

test("the cluster-mesh command answers like the CLI of the package, through a link", t => {
  const folder = mkdtempSync(join(tmpdir(), "cluster-mesh-bin-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const link = join(folder, "cluster-mesh");
  symlinkSync(join(PACKAGE_ROOT, manifest.bin["cluster-mesh"]), link);
  const env = { PATH: process.env.PATH, HOME: folder, XDG_RUNTIME_DIR: folder };
  const run = (file, args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [file, ...args], { env, encoding: "utf8" });
    return { status, stdout, stderr };
  };
  for (const args of [["--help"], ["pages", "follow", "--help"], ["status", "--json"]]) {
    const expected = run(clusterMeshCli(), args);
    assert.notEqual(expected.stdout + expected.stderr, "", `the package CLI answers ${args.join(" ")}`);
    assert.deepEqual(run(link, args), expected);
  }
});

/** Small stand-ins with the real names and commands: only npm's handling of the links is under test. */
function npmFolder(t) {
  const folder = mkdtempSync(join(tmpdir(), "cluster-mesh-npm-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const prefix = join(folder, "prefix");
  const env = { PATH: process.env.PATH, HOME: folder };
  const npm = (...args) => spawnSync("npm", [...args, "--global", "--prefix", prefix, "--offline", "--ignore-scripts",
    "--no-audit", "--no-fund", "--cache", join(folder, "cache")], { cwd: folder, env, encoding: "utf8" });
  const pack = (name, bin) => {
    const source = mkdtempSync(join(folder, "source-"));
    writeFileSync(join(source, "package.json"), JSON.stringify({ name, version: "1.0.0", bin }));
    for (const file of Object.values(bin)) {
      mkdirSync(dirname(join(source, file)), { recursive: true });
      writeFileSync(join(source, file), "#!/usr/bin/env node\n");
    }
    const packed = spawnSync("npm", ["pack", source, "--json", "--ignore-scripts", "--cache", join(folder, "cache")],
      { cwd: folder, env, encoding: "utf8" });
    assert.equal(packed.status, 0, packed.stderr);
    return join(folder, JSON.parse(packed.stdout)[0].filename);
  };
  return { npm, pack, prefix, link: join(prefix, "bin", "cluster-mesh") };
}

test("npm refuses h2a while cluster-mesh is installed apart, names the file, and accepts once it is uninstalled", t => {
  const { npm, pack, link } = npmFolder(t);
  const apart = npm("install", pack("@sentropic/cluster-mesh", { "cluster-mesh": "cli.js" }));
  assert.equal(apart.status, 0, apart.stderr);
  const before = readlinkSync(link);
  const h2a = pack("@sentropic/h2a", manifest.bin);

  const refused = npm("install", h2a);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /EEXIST/);
  assert.ok(refused.stderr.includes(link), refused.stderr);
  assert.equal(readlinkSync(link), before, "the command installed apart is left as it was");

  assert.equal(npm("uninstall", "@sentropic/cluster-mesh").status, 0);
  const accepted = npm("install", h2a);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.ok(readlinkSync(link).endsWith(`@sentropic/h2a/${manifest.bin["cluster-mesh"]}`));
});

test("npm replaces a hand-made link into the h2a folder and removes the command with h2a", t => {
  const { npm, pack, prefix, link } = npmFolder(t);
  mkdirSync(join(prefix, "bin"), { recursive: true });
  symlinkSync("../lib/node_modules/@sentropic/h2a/node_modules/@sentropic/cluster-mesh/cli.js", link);
  const installed = npm("install", pack("@sentropic/h2a", manifest.bin));
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(readlinkSync(link).endsWith(`@sentropic/h2a/${manifest.bin["cluster-mesh"]}`));
  assert.equal(npm("uninstall", "@sentropic/h2a").status, 0);
  assert.throws(() => readlinkSync(link), { code: "ENOENT" });
});

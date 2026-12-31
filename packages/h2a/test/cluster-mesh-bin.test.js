import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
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

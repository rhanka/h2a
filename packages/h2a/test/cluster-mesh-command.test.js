import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PKG = fileURLToPath(new URL("../", import.meta.url));

test("the h2a package puts the cluster-mesh command of its own dependency on the PATH", (t) => {
  const { bin } = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
  const root = mkdtempSync(join(process.env.TMPDIR, "cluster-mesh-command-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // npm installs a command as a symbolic link.
  const command = join(root, "cluster-mesh");
  symlinkSync(join(PKG, bin["cluster-mesh"]), command);
  const env = { PATH: "/usr/bin:/bin", HOME: root, XDG_RUNTIME_DIR: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root };

  const usage = spawnSync(process.execPath, [command, "no-such-command"], { encoding: "utf8", env });
  assert.equal(usage.status, 2, usage.stderr);
  assert.match(usage.stderr, /^Usage: cluster-mesh <command>/);
  assert.match(usage.stderr, /pages follow --site/);

  // The arguments and the exit status reach the command.
  const follow = spawnSync(process.execPath, [command, "pages", "follow"], { encoding: "utf8", env });
  assert.notEqual(follow.status, 0);
  assert.doesNotMatch(follow.stderr, /ERR_MODULE_NOT_FOUND/);
});

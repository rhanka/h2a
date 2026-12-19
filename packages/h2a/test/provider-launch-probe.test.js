// Startup probe budget for provider evidence (#1115 follow-up): the launch
// observer must not ask the native host for a fresh foreground probe while no
// local provider candidate exists, and must not wait at all for an entry that
// can never be observed (shell-script wrappers exec'ing another program).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { providerLaunch } from "@sentropic/h2a-runtime/provider-evidence";

const linux = process.platform === "linux";
const work = () => mkdtempSync(join(tmpdir(), "plp-"));
const cli = { applicationFacet: "cli", foregroundProcessGroup: 1 };

test("shell-wrapper entry: zero host probes and no bounded wait", { skip: !linux }, t => {
  const dir = work();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "codex");
  writeFileSync(entry, `#!/bin/sh\nexec '${process.execPath}' '${join(dir, "agent.mjs")}' "$@"\n`, { mode: 0o700 });
  let probes = 0;
  const begun = performance.now();
  const record = providerLaunch("codex", entry, [], dir, "fixture", "background", { PATH: dir })(process.pid, () => { probes++; return cli; });
  assert.equal(record, undefined);
  assert.equal(probes, 0, "an unobservable entry must not probe the native host");
  assert.ok(performance.now() - begun < 500, "an unobservable entry must not hold the launch");
});

test("node entry without a local candidate: zero host probes", { skip: !linux }, async t => {
  const dir = work();
  const leader = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => { leader.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
  await new Promise(resolve => leader.once("spawn", resolve));
  const entry = join(dir, "codex");
  writeFileSync(entry, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", { mode: 0o700 });
  let probes = 0;
  const record = providerLaunch("codex", entry, [], dir, "fixture", "background", { PATH: dir })(leader.pid, () => { probes++; return cli; });
  assert.equal(record, undefined);
  assert.equal(probes, 0, "host probes must wait for a locally observed provider candidate");
});

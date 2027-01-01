import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import YAML from "yaml";

const repo = new URL("../../../", import.meta.url);
const workflow = name => YAML.parse(readFileSync(new URL(`.github/workflows/${name}`, repo), "utf8"));

test("node-proofs-share-version", () => {
  const pin = "24.22.1";
  for (const name of [
    "ci", "node-qualification", "release-prepare", "release", "publish-rehearsal",
    "native-host-equipment", "native-namespace-qualification", "native-recovery",
    "smoke", "codex-drift", "focus-dossier",
  ]) {
    const { jobs, env } = workflow(name + ".yml");
    const caller = jobs["node-qualification"];
    if (caller) assert.equal(caller.with["pin-node-24"], pin, name);
    let setups = 0;
    for (const [id, job] of Object.entries(jobs)) {
      const label = name + "/" + id;
      const matrix = job.strategy?.matrix;
      if (matrix?.node) {
        assert.deepEqual(matrix.node, ["24"], label);
        assert.equal(matrix.include, undefined, label);
        assert.equal(matrix.exclude, undefined, label);
      }
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith("actions/setup-node@")) continue;
        setups++;
        const version = step.with["node-version"];
        if (name === "node-qualification") {
          assert.equal(version, "${{ inputs.pin-node-24 }}", label);
        } else {
          assert.equal(version === "${{ env.PIN_NODE_24 }}" ? env.PIN_NODE_24 : version, pin, label);
        }
      }
    }
    assert.ok(setups > 0, name);
  }
});

test("Docker keeps its separate digest-pinned Node 26 stages", () => {
  const docker = readFileSync(new URL("Dockerfile", repo), "utf8");
  const stages = docker.match(/^FROM .+$/gm);
  assert.equal(stages.length, 4);
  for (const stage of stages) assert.match(stage, /base\/node(?:-dev)?:26@sha256:[a-f0-9]{64} AS /);
});

for (const built of [true, false]) {
  test(`should qualify the public contract without Python or an installed fallback (build ${built})`, () => {
    const lab = mkdtempSync(join(tmpdir(), "contract-node-"));
    const bin = join(lab, "bin"), calls = join(lab, "forbidden-calls");
    for (const dir of [bin, join(lab, "scripts"), join(lab, "packages/h2a"), join(lab, "run")]) mkdirSync(dir, { recursive: true });
    cpSync(new URL("docs/contracts/golden", repo), join(lab, "docs/contracts/golden"), { recursive: true });
    cpSync(new URL("scripts/check-public-contract.sh", repo), join(lab, "scripts/check-public-contract.sh"));
    cpSync(new URL("packages/h2a-runtime/src/scoped-temp.mjs", repo), join(lab, "packages/h2a-runtime/src/scoped-temp.mjs"));
    writeFileSync(join(lab, "packages/h2a/package.json"), '{"dependencies":{}}');
    // These are owned shell canaries, never a Python interpreter or an
    // installed h2a. The gate must not attempt either command.
    for (const name of ["python3", "h2a"]) writeFileSync(join(bin, name),
      `#!/bin/sh\nprintf '%s\\n' '${name}' >> '${calls}'\nexit 99\n`, { mode: 0o700 });
    if (built) {
      const dist = join(lab, "packages/h2a/dist"); mkdirSync(dist);
      writeFileSync(join(dist, "bin.js"), `console.log(require('node:fs').readFileSync(${JSON.stringify(join(lab, "docs/contracts/golden/mcp-tools.json"))},'utf8'));`);
      const verbs = JSON.parse(readFileSync(join(lab, "docs/contracts/golden/cli-verbs.json"), "utf8"));
      writeFileSync(join(dist, "cli-contract.js"), `exports.H2A_CLI_VERB_CONTRACTS=${JSON.stringify(verbs.map(verb=>({verb})))};`);
    }
    try {
      const result = spawnSync("bash", [join(lab, "scripts/check-public-contract.sh")], {
        encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME:lab, XDG_RUNTIME_DIR:join(lab,"run"), TMPDIR:lab },
      });
      assert.equal(result.status, built ? 0 : 1, result.stdout + result.stderr);
      assert.equal(existsSync(calls), false, "only Node and this checkout's local build may qualify the contract");
      if (built) assert.match(result.stdout, /CONTRAT PUBLIC OK/);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });
}

test("should build the native namespace candidate in workspace dependency order", () => {
  const steps = workflow("native-namespace-qualification.yml").jobs["native-namespaces"].steps;
  const build = steps.findIndex(step => step.run === "npm run build");
  const qualify = steps.findIndex(step => String(step.run).includes("scripts/run-namespace-qualification.mjs"));
  assert.ok(build >= 0 && build < qualify, "the normal workspace build must precede native qualification");
  assert.equal(steps[build].if, undefined);
});

for (const [version, expected] of [
  ["0.98.13-rc.28", ["ghcr.io/rhanka/h2a-cli:0.98.13-rc.28", "ghcr.io/rhanka/h2a-cli:latest"]],
  ["0.98.13", ["ghcr.io/rhanka/h2a-cli:0.98.13", "ghcr.io/rhanka/h2a-cli:latest"]],
  ["0.98.13-rc.29", ["ghcr.io/rhanka/h2a-cli:0.98.13-rc.29"]],
]) {
  test(`docker image tags for ${version} move latest only when the version is not held`, (t) => {
    const steps = workflow("docker.yml").jobs["build-and-push"].steps;
    const lab = mkdtempSync(join(tmpdir(), "docker-tags-"));
    t.after(() => rmSync(lab, { recursive: true, force: true }));
    const output = join(lab, "output");
    writeFileSync(output, "");
    const script = steps.find((step) => step.id === "tags").run.replaceAll("${{ github.repository }}", "rhanka/h2a");
    const run = spawnSync("bash", ["-c", script], {
      cwd: fileURLToPath(repo), encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_REF: `refs/tags/v${version}`, GITHUB_OUTPUT: output },
    });
    assert.equal(run.status, 0, run.stderr);
    const tags = /^tags=(.*)$/m.exec(readFileSync(output, "utf8"));
    assert.deepEqual(tags?.[1].split(","), expected);
    assert.equal(steps.find((step) => step.name === "Build and push").with.tags, "${{ steps.tags.outputs.tags }}");
  });
}

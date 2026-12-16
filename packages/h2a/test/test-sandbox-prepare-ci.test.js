import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scopedMkdtemp } from "../../h2a-runtime/src/scoped-temp.mjs";
import { QUALIFICATION_INCOMPLETE_EXIT } from "../../../scripts/test-sandbox-contract.mjs";
import { runPrepareCi } from "../../../scripts/test-sandbox.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const FAKE_MOUNTINFO = "1 0 0:1 / /tmp rw - tmpfs tmpfs rw\n";
const DEB822_UBUNTU_SOURCES = "/etc/apt/sources.list.d/ubuntu.sources";
const CLASSIC_UBUNTU_SOURCES = "/etc/apt/sources.list";
const UBUNTU_ONLY_CLASSIC_SOURCES = "deb http://archive.ubuntu.com/ubuntu noble main restricted\n";
const MIXED_CLASSIC_SOURCES = [
  "deb http://archive.ubuntu.com/ubuntu noble main restricted",
  "deb http://ppa.launchpad.net/third-party/ubuntu noble main",
  "deb https://download.docker.com/linux/ubuntu noble stable",
  "",
].join("\n");

function runPreparedScenario(scenario) {
  const { existingFiles, onSpawn, envOverrides = {}, platform = "linux", aptSourceText = "" } = scenario;
  const stageRoot = scopedMkdtemp("test-sandbox-prepare-ci-", REPO_ROOT, "tests");
  const calls = [];
  let out = "";
  let err = "";
  let exitCode = null;
  try {
    const env = {
      GITHUB_ACTIONS: "true",
      RUNNER_ENVIRONMENT: "github-hosted",
      H2A_TEST_STAGE_ROOT: stageRoot,
      ...envOverrides,
    };
    const fileSet = new Set(existingFiles);
    runPrepareCi({
      env,
      platform,
      hasFile: (filePath) => fileSet.has(filePath),
      readText: (filePath) => {
        if (filePath === "/proc/self/mountinfo") {
          return FAKE_MOUNTINFO;
        }
        return filePath === CLASSIC_UBUNTU_SOURCES ? aptSourceText : "0\n";
      },
      stdout: {
        write: (chunk) => {
          out += String(chunk);
        },
      },
      stderr: {
        write: (chunk) => {
          err += String(chunk);
        },
      },
      exit: (code) => {
        exitCode = code;
        return code;
      },
      runSync: (command, args, options) => {
        calls.push({ command, args: [...args], options });
        return onSpawn(command, args, calls.length);
      },
    });
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
  return { calls, out, err, exitCode };
}

function assertOptionPair(args, optionValue) {
  const index = args.indexOf(optionValue);
  assert.ok(index > 0, `expected option ${optionValue} in ${JSON.stringify(args)}`);
  assert.equal(args[index - 1], "-o", `expected -o before ${optionValue} in ${JSON.stringify(args)}`);
}

describe("test-sandbox --prepare-ci APT source restriction (#999)", () => {
  it("restricts apt-get update and install to deb822 ubuntu.sources on Ubuntu 24.04", () => {
    let installed = false;
    const result = runPreparedScenario({
      existingFiles: [DEB822_UBUNTU_SOURCES, CLASSIC_UBUNTU_SOURCES],
      onSpawn: (command, args) => {
        if (command === "bwrap") {
          return { status: installed ? 0 : 1, stderr: installed ? "" : "bwrap missing" };
        }
        if (command === "which") {
          return { status: 1 };
        }
        if (command === "sudo" && args.includes("install")) {
          installed = true;
          return { status: 0 };
        }
        return { status: 0 };
      },
    });

    assert.equal(result.exitCode, 0, result.err);
    const updateCall = result.calls.find((c) => c.command === "sudo" && c.args.includes("update"));
    const installCall = result.calls.find((c) => c.command === "sudo" && c.args.includes("install"));
    assert.ok(updateCall, "expected apt-get update call");
    assert.ok(installCall, "expected apt-get install call");

    for (const call of [updateCall, installCall]) {
      assertOptionPair(call.args, "DPkg::Lock::Timeout=120");
      assertOptionPair(call.args, `Dir::Etc::sourcelist=${DEB822_UBUNTU_SOURCES}`);
      assertOptionPair(call.args, "Dir::Etc::sourceparts=-");
    }
    assert.ok(installCall.args.includes("bubblewrap"));
    assert.ok(installCall.args.includes("uidmap"));
  });

  it("refuses apt-get when only the classic /etc/apt/sources.list exists", () => {
    const result = runPreparedScenario({
      existingFiles: [CLASSIC_UBUNTU_SOURCES],
      aptSourceText: UBUNTU_ONLY_CLASSIC_SOURCES,
      onSpawn: (command) => {
        if (command === "bwrap" || command === "which") {
          return { status: 1, stderr: "missing" };
        }
        return { status: 0 };
      },
    });

    assert.equal(result.calls.filter((c) => c.command === "sudo").length, 0, "apt-get must not run");
    assert.equal(result.exitCode, QUALIFICATION_INCOMPLETE_EXIT, result.err);
    assert.match(result.err, /qualification-incomplete: classic \/etc\/apt\/sources\.list/);
    assert.match(result.err, /refusing to run apt-get over unrestricted sources/);
  });

  it("refuses the classic /etc/apt/sources.list when it mixes third-party repositories", () => {
    const result = runPreparedScenario({
      existingFiles: [CLASSIC_UBUNTU_SOURCES],
      aptSourceText: MIXED_CLASSIC_SOURCES,
      onSpawn: (command) => {
        if (command === "bwrap" || command === "which") {
          return { status: 1, stderr: "missing" };
        }
        return { status: 0 };
      },
    });

    assert.equal(result.calls.filter((c) => c.command === "sudo").length, 0, "apt-get must not run");
    assert.equal(result.exitCode, QUALIFICATION_INCOMPLETE_EXIT, result.err);
    const spawnedArgs = result.calls.flatMap((call) => call.args);
    assert.ok(!spawnedArgs.some((arg) => arg.includes("sources.list")), "classic list must never reach apt-get");
    assert.ok(!spawnedArgs.some((arg) => arg.includes("ppa.launchpad.net")), "third-party URI must never reach apt");
    assert.match(result.err, /qualification-incomplete: classic \/etc\/apt\/sources\.list/);
  });

  it("refuses before invoking apt-get when neither Ubuntu source file exists", () => {
    const result = runPreparedScenario({
      existingFiles: [],
      onSpawn: (command) => {
        if (command === "bwrap" || command === "which") {
          return { status: 1, stderr: "missing" };
        }
        return { status: 0 };
      },
    });

    assert.equal(result.calls.filter((c) => c.command === "sudo").length, 0, "apt-get must not run");
    assert.equal(result.exitCode, QUALIFICATION_INCOMPLETE_EXIT, result.err);
    assert.match(result.err, /qualification-incomplete: neither \/etc\/apt\/sources\.list\.d\/ubuntu\.sources/);
    assert.match(result.err, /refusing to run apt-get over unrestricted sources/);
  });

  it("retries up to 3 times and fails closed with qualification-incomplete when apt-get fails", () => {
    const result = runPreparedScenario({
      existingFiles: [DEB822_UBUNTU_SOURCES],
      onSpawn: (command, args) => {
        if (command === "bwrap" || command === "which") {
          return { status: 1, stderr: "missing" };
        }
        if (command === "sudo" && args.includes("update")) {
          return { status: 100 };
        }
        return { status: 1 };
      },
    });

    const updateCalls = result.calls.filter((c) => c.command === "sudo" && c.args.includes("update"));
    const installCalls = result.calls.filter((c) => c.command === "sudo" && c.args.includes("install"));
    assert.equal(updateCalls.length, 3, "expected 3 bounded apt-get update attempts");
    assert.equal(installCalls.length, 0, "install must not run when update fails");
    assert.equal(result.exitCode, QUALIFICATION_INCOMPLETE_EXIT);
    assert.match(result.err, /qualification-incomplete: failed to install bubblewrap and uidmap via apt-get/);
  });

  it("retries up to 3 times and fails closed with qualification-incomplete when apt-get install fails", () => {
    const result = runPreparedScenario({
      existingFiles: [DEB822_UBUNTU_SOURCES],
      onSpawn: (command, args) => {
        if (command === "bwrap" || command === "which") {
          return { status: 1, stderr: "missing" };
        }
        if (command === "sudo" && args.includes("update")) {
          return { status: 0 };
        }
        if (command === "sudo" && args.includes("install")) {
          return { status: 100 };
        }
        return { status: 1 };
      },
    });

    const updateCalls = result.calls.filter((c) => c.command === "sudo" && c.args.includes("update"));
    const installCalls = result.calls.filter((c) => c.command === "sudo" && c.args.includes("install"));
    assert.equal(updateCalls.length, 3, "expected 3 bounded apt-get update attempts");
    assert.equal(installCalls.length, 3, "expected 3 bounded apt-get install attempts");
    assert.equal(result.exitCode, QUALIFICATION_INCOMPLETE_EXIT);
    assert.match(result.err, /qualification-incomplete: failed to install bubblewrap and uidmap via apt-get/);
  });

  it("retries bounded attempts and succeeds when apt-get recovers before attempt limit", () => {
    let updateAttempts = 0;
    let installed = false;
    const result = runPreparedScenario({
      existingFiles: [DEB822_UBUNTU_SOURCES],
      onSpawn: (command, args) => {
        if (command === "bwrap") {
          return { status: installed ? 0 : 1, stderr: installed ? "" : "missing" };
        }
        if (command === "which") {
          return { status: 1 };
        }
        if (command === "sudo" && args.includes("update")) {
          updateAttempts += 1;
          return { status: updateAttempts < 2 ? 100 : 0 };
        }
        if (command === "sudo" && args.includes("install")) {
          installed = true;
          return { status: 0 };
        }
        return { status: 0 };
      },
    });

    assert.equal(updateAttempts, 2);
    assert.equal(result.exitCode, 0, result.err);
  });

  it("refuses --prepare-ci outside disposable Linux GitHub-hosted runners without running sudo", () => {
    const result = runPreparedScenario({
      existingFiles: [DEB822_UBUNTU_SOURCES],
      envOverrides: { GITHUB_ACTIONS: "", RUNNER_ENVIRONMENT: "" },
      onSpawn: () => {
        throw new Error("spawner must not be called outside disposable Linux CI");
      },
    });

    assert.equal(result.calls.length, 0);
    assert.equal(result.exitCode, QUALIFICATION_INCOMPLETE_EXIT);
    assert.match(result.err, /qualification-incomplete: --prepare-ci is restricted/);
  });

  it("fails loudly when the invocation entry point cannot be resolved", () => {
    const scriptUrl = pathToFileURL(resolve(REPO_ROOT, "scripts", "test-sandbox.mjs")).href;
    const probe = [
      "process.argv[1] = process.env.H2A_ENTRY_PROBE;",
      `await import(${JSON.stringify(scriptUrl)});`,
      "process.exit(0);",
      "",
    ].join("\n");
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, H2A_ENTRY_PROBE: resolve(REPO_ROOT, "tmp", "missing-entry-probe.mjs") },
    });

    assert.equal(res.status, 1, `expected a loud failure, got ${res.status}: ${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /test-sandbox: cannot resolve invocation entry point/);
  });
});

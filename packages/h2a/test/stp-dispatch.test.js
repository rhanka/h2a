import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runStp } from "../src/stp.mjs";
import cliManifest from "../../cli/package.json" with { type: "json" };
import h2aManifest from "../package.json" with { type: "json" };

const stpBin = fileURLToPath(new URL(`../../cli/${cliManifest.bin.stp}`, import.meta.url));
const h2aBin = fileURLToPath(new URL(`../${h2aManifest.bin.h2a}`, import.meta.url));

function invoke(bin, ...argv) {
  const result = spawnSync(process.execPath, [bin, ...argv], { encoding: "utf8" });
  assert.ifError(result.error);
  return result;
}

const reserved = new Map([
  ["app", "@sentropic/build-cli"],
  ["surface", null],
  ["focus", "@sentropic/focus/cli"],
  ["agent-stats", "@sentropic/agent-stats/cli"],
  ["design", "@sentropic/design-system-skills/cli"],
  ["h2a", new URL("../src/cli-adapter.js", import.meta.url).href],
  ["knowledge", "@sentropic/graphify/cli"],
  ["remote", "sentropic-remote/cli"],
  ["track", "@sentropic/track/cli"],
  ["report", "@sentropic/track/cli"],
]);

function fixture(overrides = {}) {
  const output = [], errors = [], sessions = [], imports = [];
  const deps = {
    credential: () => true,
    terminal: true,
    log: line => output.push(line),
    error: line => errors.push(line),
    session: request => { sessions.push(request); return 7; },
    importer: specifier => { imports.push(specifier); throw Object.assign(new Error("fixture absent"), { code: "ERR_MODULE_NOT_FOUND" }); },
    ...overrides,
  };
  return { run: argv => runStp(argv, deps), output, errors, sessions, imports };
}

test("the workspace exposes both historical bins from a private package", () => {
  assert.equal(cliManifest.name, "@sentropic/cli");
  assert.equal(cliManifest.private, true);
  assert.deepEqual(cliManifest.bin, { stp: "./bin/stp.mjs", sentropic: "./bin/stp.mjs" });
});

test("root help aliases take priority over all trailing arguments", async () => {
  for (const flag of ["--help", "-h"]) {
    const cli = fixture();
    assert.equal(await cli.run([flag, "-c"]), 0);
    assert.match(cli.output.join("\n"), /Usage:/);
    assert.deepEqual(cli.imports, []);
    assert.deepEqual(cli.sessions, []);
  }
});

test("each launcher uses its own package version", () => {
  const standalone = invoke(stpBin, "--version", "-c");
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.equal(standalone.stdout, `stp ${cliManifest.version}\n`);

  const compatibility = invoke(h2aBin, "stp", "--version", "-c");
  assert.equal(compatibility.status, 0, compatibility.stderr);
  assert.equal(compatibility.stdout, `stp ${h2aManifest.version}\n`);
});

test("stp h2a preserves legacy output and exit codes", () => {
  for (const [argv, status] of [
    [["--help"], 0],
    [["--version"], 0],
    [["explain", "--invalid"], 1],
  ]) {
    const legacy = invoke(h2aBin, ...argv);
    assert.equal(legacy.status, status, legacy.stderr);

    const delegated = invoke(stpBin, "h2a", ...argv);
    assert.equal(delegated.status, status, delegated.stderr);
    assert.equal(delegated.stdout, legacy.stdout);
    assert.equal(delegated.stderr, legacy.stderr);

    const compatibility = invoke(h2aBin, "stp", "h2a", ...argv);
    assert.equal(compatibility.status, status, compatibility.stderr);
    assert.equal(compatibility.stdout, legacy.stdout);
    assert.equal(compatibility.stderr, legacy.stderr);
  }
});

test("stp agent-stats preserves nested arguments and Commander exit codes", () => {
  const help = invoke(stpBin, "agent-stats", "report", "--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--agent <id>/);

  const invalid = invoke(stpBin, "agent-stats", "report", "--agent");
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /--agent <id>.*argument missing/);
});

test("reserved commands pass arguments and exit codes through", async () => {
  for (const [name, specifier] of reserved) {
    if (specifier === null || name === "agent-stats") continue;
    const rest = ["--help", "", "fixture argument"];
    const run = args => {
      assert.deepEqual(args, name === "report" ? ["report", ...rest] : rest);
      return 23;
    };
    const cli = fixture({ importer: actual => {
      assert.equal(actual, specifier);
      return { run, runAppCli: run, version: "0.0.0" };
    } });
    assert.equal(await cli.run([name, ...rest]), 23);
    assert.deepEqual(cli.sessions, []);
  }
});

test("reserved names never start a session when their handler fails or is unavailable", async () => {
  for (const [name] of reserved) {
    const cli = fixture({ credential: () => assert.fail("session credential read") });
    const status = await cli.run([name, "--fixture-unknown"]);
    assert.equal(status, 1, name);
    assert.match(cli.errors.join("\n"), new RegExp(name));
    assert.deepEqual(cli.sessions, []);
  }
});

test("a broken installed delegate reports its import failure", async () => {
  const cli = fixture({ importer: () => { throw new Error("fixture initialization failed"); } });
  assert.equal(await cli.run(["focus"]), 1);
  assert.match(cli.errors.join("\n"), /focus.*fixture initialization failed/);
  assert.deepEqual(cli.sessions, []);
});

for (const [argv, request] of [
  [["-c"], { mode: "continue" }],
  [["-r"], { mode: "resume" }],
  [["-r", "fixture-id"], { mode: "resume", id: "fixture-id" }],
  [[], { mode: "new" }],
]) {
  test(`interactive dispatch for ${JSON.stringify(argv)}`, async () => {
    const cli = fixture();
    assert.equal(await cli.run(argv), 7);
    assert.deepEqual(cli.sessions, [request]);
    assert.deepEqual(cli.imports, []);
  });
}

test("bare invocation without credentials prints setup and help without loading delegates", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("network request"));
  const cli = fixture({ credential: () => false });
  assert.equal(await cli.run([]), 0);
  assert.match(cli.output.join("\n"), /credential[\s\S]*Usage:/i);
  assert.deepEqual(cli.errors, []);
  assert.deepEqual(cli.sessions, []);
  assert.deepEqual(cli.imports, []);
  assert.equal(fetch.mock.callCount(), 0);
});

test("each explicit session request requires local credentials", async () => {
  for (const argv of [["-c"], ["-r"], ["-r", "fixture-id"]]) {
    const cli = fixture({ credential: () => false });
    assert.equal(await cli.run(argv), 1);
    assert.match(cli.errors.join("\n"), /credential/i);
    assert.deepEqual(cli.sessions, []);
    assert.deepEqual(cli.imports, []);
  }
});

test("configured bare invocation without a terminal explains the terminal requirement before help", async () => {
  const cli = fixture({ terminal: false });
  assert.equal(await cli.run([]), 0);
  assert.match(cli.output.join("\n"), /interactive terminal is required[\s\S]*Usage:/i);
  assert.deepEqual(cli.sessions, []);
});

test("each explicit session request requires a terminal", async () => {
  for (const argv of [["-c"], ["-r"], ["-r", "fixture-id"]]) {
    const cli = fixture({ terminal: false });
    assert.equal(await cli.run(argv), 1);
    assert.match(cli.errors.join("\n"), /terminal/i);
    assert.deepEqual(cli.sessions, []);
  }
});

test("unknown first arguments, including positional prompts, are syntax errors", async () => {
  for (const first of ["some prompt", "--unknown", "", "-v"]) {
    const cli = fixture({ credential: () => assert.fail("session credential read") });
    assert.equal(await cli.run([first, "--help"]), 2);
    assert.match(cli.errors.join("\n"), /syntax/i);
    assert.deepEqual(cli.sessions, []);
    assert.deepEqual(cli.imports, []);
  }
});

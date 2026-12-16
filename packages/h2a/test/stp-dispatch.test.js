import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createPrivateTestDirectory, nativeTestEnvironment } from "./helpers/native-isolation.js";
import { runStp } from "../../h2a-runtime/src/stp.mjs";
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
  ["h2a", null],
  ["knowledge", "@sentropic/graphify/cli"],
  ["remote", "sentropic-remote/cli"],
  ["track", "@sentropic/track/cli"],
  ["report", "@sentropic/track/cli"],
]);

function fixture(overrides = {}) {
  const output = [], errors = [], sessions = [], imports = [];
  const deps = {
    version: cliManifest.version,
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

test("the workspace exposes both historical bins from the public umbrella package", () => {
  assert.equal(cliManifest.name, "@sentropic/cli");
  assert.equal(cliManifest.version, "0.6.0-pre.1");
  assert.notEqual(cliManifest.private, true);
  assert.equal(cliManifest.publishConfig?.access, "public");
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
  assert.equal(standalone.stdout.split("\n")[0], `stp ${cliManifest.version}`);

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


function installedFixture(t, { version = h2aManifest.version, bin = "dist/bin.mjs", body = "", escape = false } = {}) {
  const root = createPrivateTestDirectory("stp-install-");
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const cli = join(root, "bin", "stp.mjs");
  const scope = join(root, "node_modules", "@sentropic");
  const h2a = join(scope, "h2a");
  const dist = join(h2a, "dist");
  mkdirSync(join(root, "bin"));
  mkdirSync(dist, { recursive: true });
  copyFileSync(stpBin, cli);
  cpSync(fileURLToPath(new URL("../../cli/src", import.meta.url)), join(root, "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify(cliManifest));
  writeFileSync(join(h2a, "package.json"), JSON.stringify({
    name: h2aManifest.name, version, exports: "./dist/index.mjs", bin: { h2a: bin },
  }));
  writeFileSync(join(dist, "index.mjs"), 'throw new Error("public entry was evaluated");');
  const decoy = join(root, "bin", "h2a");
  writeFileSync(decoy, '#!/bin/sh\nprintf "PATH decoy ran"\nexit 99\n', { mode: 0o755 });
  const installedBin = join(dist, "bin.mjs");
  if (escape) symlinkSync(decoy, installedBin);
  else writeFileSync(installedBin, body);
  symlinkSync(fileURLToPath(new URL("../../h2a-runtime/", import.meta.url)), join(scope, "h2a-runtime"), "junction");
  return { cli, root, env: { ...process.env, PATH: join(root, "bin") + delimiter + process.env.PATH } };
}

test("the installed h2a bin receives literal arguments and all three standard streams", t => {
  const pinnedH2a = cliManifest.peerDependencies?.[h2aManifest.name] ?? cliManifest.dependencies?.[h2aManifest.name];
  assert.equal(pinnedH2a, h2aManifest.version);
  const { cli, env } = installedFixture(t, { body: `
    import { readFileSync } from "node:fs";
    console.log(JSON.stringify(process.argv.slice(2)));
    console.error(readFileSync(0, "utf8"));
    process.exitCode = 47;
  ` });
  const argv = ["--", "", "two words", "$(echo expanded)", ";", "*"];
  const result = spawnSync(process.execPath, [cli, "h2a", ...argv], { env, input: "stdin fixture", encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 47, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), argv);
  assert.equal(result.stderr, "stdin fixture\n");
});

test("an incompatible, missing or escaped h2a bin fails without using PATH", t => {
  for (const [options, message] of [
    [{ version: "0.0.0" }, /incompatible.*0\.0\.0/i],
    [{ bin: "dist/absent.mjs" }, /stp h2a:.*absent/i],
    [{ escape: true }, /stp h2a:.*outside/i],
  ]) {
    const { cli, env } = installedFixture(t, options);
    const result = spawnSync(process.execPath, [cli, "h2a"], { env, encoding: "utf8", timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  for (const group of [false, true]) {
    test(`stp relays ${signal} once from the ${group ? "process group" : "launcher PID"}`, {
      skip: process.platform === "win32", timeout: 10000,
    }, async t => {
      const { cli, env } = installedFixture(t, { body: `
        let count = 0;
        const signal = ${JSON.stringify(signal)};
        process.on(signal, () => {
          if (++count === 1) setTimeout(() => {
            console.log(count);
            process.removeAllListeners(signal);
            process.kill(process.pid, signal);
          }, 100);
        });
        setTimeout(() => process.exit(90), 4000).unref();
        process.stdin.resume();
        console.log("ready");
      ` });
      const child = spawn(process.execPath, [cli, "h2a"], { detached: true, env });
      t.after(() => child.kill("SIGKILL"));
      const closed = once(child, "close");
      let stdout = "";
      let stderr = "";
      child.stderr.on("data", data => { stderr += data; });
      child.stdout.on("data", data => {
        stdout += data;
        if (stdout === "ready\n") process.kill(group ? -child.pid : child.pid, signal);
      });
      const [code, received] = await closed;
      assert.equal(code, null, stderr);
      assert.equal(received, signal);
      assert.equal(stdout, "ready\n1\n");
    });
  }
}


test("stp preserves the foreground terminal and delivers Ctrl-C once", {
  skip: process.platform === "win32", timeout: 10000,
}, async t => {
  const { cli, root, env } = installedFixture(t, { body: `
    let count = 0;
    process.on("SIGINT", () => {
      if (++count === 1) setTimeout(() => {
        console.log("interrupts=" + count);
        process.removeAllListeners("SIGINT");
        process.kill(process.pid, "SIGINT");
      }, 100);
    });
    console.log("tty=" + process.stdin.isTTY + ":" + process.stdout.isTTY);
    process.stdin.resume();
    setTimeout(() => process.exit(90), 4000).unref();
  ` });
  const pty = createRequire(new URL("../../h2a-runtime/package.json", import.meta.url))("node-pty");
  const terminal = pty.spawn(process.execPath, [cli, "h2a"], {
    cwd: root, env: { ...nativeTestEnvironment(root), PATH: env.PATH },
    name: "xterm-256color", cols: 80, rows: 24,
  });
  let ended = false;
  t.after(() => { if (!ended) terminal.kill("SIGKILL"); });
  let output = "";
  let interrupted = false;
  const result = await new Promise(resolve => {
    terminal.onExit(event => { ended = true; resolve(event); });
    terminal.onData(data => {
      output += data;
      if (!interrupted && output.includes("tty=true:true")) {
        interrupted = true;
        terminal.write("\u0003");
      }
    });
  });
  assert.match(output, /tty=true:true/);
  assert.match(output, /interrupts=1\b/);
  assert.equal(result.signal, constants.signals.SIGINT);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  H2A_RUN_API_VERSION,
  buildH2aRunInvocation,
  createMcpServer,
  executeH2aRunWithSpawn,
  recordMcpRunDelegation,
  runMcpStdio,
  validateH2aRunRequest
} from "../dist/index.js";

function withWorkspace(fn) {
  const workspaceRoot = realpathSync(process.cwd());
  const tmpBase = join(workspaceRoot, "tmp");
  mkdirSync(tmpBase, { recursive: true });
  const workspace = mkdtempSync(join(tmpBase, ".h2a-run-test-"));
  const storeRoot = mkdtempSync(join(tmpdir(), "h2a-run-store-"));
  try {
    return fn({ workspaceRoot, workspace, storeRoot });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(storeRoot, { recursive: true, force: true });
  }
}

function withUnsafeTemporaryWorkspace(fn) {
  return fn({ workspaceRoot: "/", workspace: "/tmp/h2a-run-unsafe-fictional" });
}

async function withWorkspaceAsync(fn) {
  const workspaceRoot = realpathSync(process.cwd());
  const tmpBase = join(workspaceRoot, "tmp");
  mkdirSync(tmpBase, { recursive: true });
  const workspace = mkdtempSync(join(tmpBase, ".h2a-run-test-"));
  const storeRoot = mkdtempSync(join(tmpdir(), "h2a-run-store-"));
  try {
    return await fn({ workspaceRoot, workspace, storeRoot });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(storeRoot, { recursive: true, force: true });
  }
}

function request(workspace, overrides = {}) {
  return {
    profile: "codex",
    name: "review-worker",
    workspace,
    prompt: "Review --flag; $(touch /tmp/must-not-run)",
    background: true,
    gateway: "off",
    headless: true,
    h2aSidecar: false,
    model: "gpt-5.6-terra",
    effort: "xhigh",
    ...overrides
  };
}

function runtimeResult(req, overrides = {}) {
  return {
    kind: "h2a.run.result",
    version: 1,
    apiVersion: H2A_RUN_API_VERSION,
    runtimeVersion: "0.85.16",
    ok: true,
    state: "started",
    session: {
      id: req.name,
      tmuxSession: `h2a-${req.name}`,
      pane: "%7",
      profile: req.profile,
      workspace: req.workspace,
      mode: req.headless ? "headless" : "interactive",
      background: true,
      gateway: "direct",
      h2aSidecar: req.h2aSidecar,
      pid: 4242
    },
    attach: req.headless
      ? null
      : { command: "h2a", args: ["attach", req.name] },
    ...overrides
  };
}

test("routes the runtime subprocess environment for each supported agent profile", () => {
  withWorkspace(({ workspace, workspaceRoot }) => {
    for (const profile of ["codex", "claude", "muse", "vibe", "agy"]) {
      const name = `fixture-${profile}`;
      const req = validateH2aRunRequest(request(workspace, {
        profile, name, model: undefined, effort: undefined, headless: false,
      }), workspaceRoot);
      executeH2aRunWithSpawn(req, (_command, _args, options) => {
        const temporary = join(workspaceRoot, "tmp", ".h2a-tmp", name);
        for (const variable of ["TMPDIR", "TMP", "TEMP"]) assert.equal(options.env[variable], temporary);
        return { status: 0, stdout: JSON.stringify(runtimeResult(req)), stderr: "" };
      });
    }
  });
});


test("h2a_run descriptor allows name-only status and lets launches omit the constant background flag", () => {
  withWorkspace(({ workspaceRoot, storeRoot }) => {
    const server = createMcpServer({
      root: storeRoot,
      workspaceRoot,
      runExecutor: () => ({ error: "not called" })
    });
    const descriptor = server.listTools().find((tool) => tool.name === "h2a_run");
    assert.ok(descriptor);
    assert.equal(descriptor.inputSchema.additionalProperties, false);
    assert.deepEqual(descriptor.inputSchema.required, ["name"]);
    assert.deepEqual(descriptor.inputSchema.anyOf, [
      { maxProperties: 1 },
      { required: ["profile", "workspace", "prompt"] }
    ]);
    assert.equal(descriptor.inputSchema.properties.background.const, true);
    assert.deepEqual(descriptor.inputSchema.properties.profile.enum, [
      "claude",
      "codex",
      "agy",
      "muse",
      "vibe"
    ]);
    assert.equal(
      descriptor.inputSchema.properties.agent.pattern,
      "^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$"
    );
    assert.match(
      descriptor.inputSchema.properties.effort.description,
      /gemini-4-carbon.*refuses max/i
    );
  });
});

test("h2a_run refuses caller-owned Muse isolation controls before launching", () => {
  withWorkspace(({ workspaceRoot, workspace, storeRoot }) => {
    const server = createMcpServer({
      root: storeRoot,
      workspaceRoot,
      runExecutor: () => assert.fail("Muse must not start"),
    });
    for (const override of [
      { disableSandbox: true }, { "--disable-sandbox": true }, { outerIsolation: false },
      { isolation: "off" }, { args: ["--disable-sandbox"] },
    ]) {
      const result = server.callTool("h2a_run", request(workspace, { profile: "muse", ...override }));
      assert.equal(result.code, "muse-sandbox-violation");
      assert.equal(result.retrySafe, false);
    }
  });
});

test("the shipped run CLI refuses Muse isolation overrides with a typed failure", () => {
  const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
  for (const flag of ["--disable-sandbox", "--no-outer-isolation", "--isolation=off"]) {
    const refused = spawnSync(process.execPath, [bin, "run", "--headless", "muse", "--json", flag], { encoding: "utf8" });
    assert.equal(refused.status, 2, refused.stderr);
    const result = JSON.parse(refused.stdout);
    assert.equal(result.code, "muse-sandbox-violation");
    assert.equal(result.state, "not-started");
    assert.equal(result.retrySafe, false);
  }
});

test("h2a_run validates every structured profile and returns the real launcher result", async () => {
  await withWorkspaceAsync(async ({ workspaceRoot, workspace, storeRoot }) => {
    for (const profile of ["claude", "codex", "agy", "muse", "vibe"]) {
      let captured;
      const server = createMcpServer({
        root: storeRoot,
        workspaceRoot,
        runExecutor: (req) => {
          captured = req;
          return runtimeResult(req);
        }
      });
      const args = request(workspace, {
        profile,
        name: `${profile}-worker`,
        headless: false,
        h2aSidecar: true,
        ...(profile === "agy"
          ? { agent: "stp", model: "gemini-3.7-flash-high", effort: "high" }
          : {})
      });

      // The server executor is async (it awaits the delegation preflight
      // before launching), so callTool answers with a promise on this path.
      const result = await server.callTool("h2a_run", args);
      assert.equal(result.error, undefined);
      assert.equal(result.session.id, `${profile}-worker`);
      assert.equal(result.session.profile, profile);
      assert.deepEqual(captured, args);
    }
  });
});

test("h2a_run should admit Ember xhigh and max through Muse validation", async () => {
  await withWorkspaceAsync(async ({ workspaceRoot, workspace, storeRoot }) => {
    for (const effort of ["xhigh", "max"]) {
      let captured;
      const server = createMcpServer({ root: storeRoot, workspaceRoot,
        runExecutor: (req) => { captured = req; return runtimeResult(req); } });
      const args = request(workspace, { profile: "muse", model: "muse-ember-1.0", effort, headless: false });
      // The server executor is async (it awaits the delegation preflight
      // before launching), so callTool answers with a promise on this path.
      assert.equal((await server.callTool("h2a_run", args)).error, undefined);
      assert.equal(captured.effort, effort);
      const invocation = buildH2aRunInvocation(captured, "/opt/h2a/bin.js");
      assert.equal(invocation.args[invocation.args.indexOf("--model") + 1], "muse-ember-1.0");
      assert.equal(invocation.args[invocation.args.indexOf("--effort") + 1], effort);
    }
    assert.throws(() => validateH2aRunRequest(request(workspace, { profile: "vibe", effort: "max", headless: false }), workspaceRoot), /effort/);
  });
});

test("h2a_run forwards Claude Opus at max effort to the run CLI", async () => {
  await withWorkspaceAsync(async ({ workspaceRoot, workspace, storeRoot }) => {
    let captured;
    const server = createMcpServer({ root: storeRoot, workspaceRoot,
      runExecutor: (req) => { captured = req; return runtimeResult(req); } });
    const args = request(workspace, { profile: "claude", model: "claude-opus-5-5", effort: "max", headless: false });
    assert.equal((await server.callTool("h2a_run", args)).error, undefined);
    const { args: argv } = buildH2aRunInvocation(captured, "/opt/h2a/bin.js");
    assert.equal(argv[argv.indexOf("--model") + 1], "claude-opus-5-5");
    assert.equal(argv[argv.indexOf("--effort") + 1], "max");
    assert.throws(() => validateH2aRunRequest({ ...args, effort: "ultra" }, workspaceRoot), /Claude, Codex and Muse also accept max/);
  });
});

test("h2a_run accepts an omitted background flag, refuses false, and reads status by name", async () => {
  await withWorkspaceAsync(async ({ workspaceRoot, workspace, storeRoot }) => {
    let launches = 0;
    const server = createMcpServer({ root: storeRoot, workspaceRoot,
      runExecutor: (req) => { launches++; return runtimeResult(req); } });
    const { background: _background, ...args } = request(workspace, { headless: false });
    const launched = await server.callTool("h2a_run", args);
    assert.equal(launched.error, undefined);
    assert.equal(launched.session.background, true);
    assert.deepEqual(await server.callTool("h2a_run", { name: args.name }), launched);
    assert.deepEqual(await server.callTool("h2a_run", { name: args.name, background: true }), launched);
    assert.equal((await server.callTool("h2a_run", { name: "never-launched", background: true })).code, "launch_not_found");
    assert.match((await server.callTool("h2a_run", { ...args, background: false })).error, /'background' must be true/);
    assert.match((await server.callTool("h2a_run", { name: args.name, workspace })).error, /'profile'/);
    assert.equal(launches, 1);
  });
});

for (const [model, effort] of [["gpt-6.2-astra", "max"], ["gpt-6.2-sol", "xhigh"]]) {
  test(`h2a_run forwards Codex ${model} with ${effort} effort`, async () => {
    await withWorkspaceAsync(async ({ workspaceRoot, workspace, storeRoot }) => {
      const server = createMcpServer({ root: storeRoot, workspaceRoot,
        runExecutor: (req) => {
          const invocation = buildH2aRunInvocation(req, "/opt/h2a/bin.js");
          assert.deepEqual(invocation.args.slice(-5), ["--model", model, "--effort", effort, "--headless"]);
          return runtimeResult(req);
        } });
      // The server executor is async (it awaits the delegation preflight
      // before launching), so callTool answers with a promise on this path.
      const result = await server.callTool("h2a_run", request(workspace, { model, effort }));
      assert.equal(result.error, undefined);
      assert.equal(result.session.profile, "codex");
    });
  });
}

test("MCP launch records post-launch delegation evidence outside the CLI argv/env", () => {
  withWorkspace(({ workspace, storeRoot }) => {
    const delegation = {
      origin: "mcp:h2a_run",
      delegatorInstance: "codex:owner:abc",
      delegatorTmuxSession: "h2a-owner"
    };
    recordMcpRunDelegation(storeRoot, runtimeResult(request(workspace)), delegation);
    const record = JSON.parse(
      readFileSync(join(storeRoot, "registry", "mcp-delegations.jsonl"), "utf8")
    );
    assert.deepEqual(
      {
        workerTmuxSession: record.workerTmuxSession,
        workerPid: record.workerPid,
        origin: record.origin,
        delegatorInstance: record.delegatorInstance,
        delegatorTmuxSession: record.delegatorTmuxSession
      },
      { workerTmuxSession: "h2a-review-worker", workerPid: 4242, ...delegation }
    );
    const invocation = buildH2aRunInvocation(
      { ...request(workspace), delegation },
      "/opt/h2a/bin.js"
    );
    assert.equal(invocation.args.some((arg) => arg.includes("delegat")), false);
    assert.equal(invocation.env, undefined);
  });
});

test("h2a_run threads --bare / --no-bare into the CLI invocation; default omits both", () => {
  const base = {
    profile: "claude",
    name: "gw-native",
    workspace: "/opt/ws",
    prompt: "hi",
    background: true,
    gateway: "required",
    headless: false,
    h2aSidecar: true
  };
  const none = buildH2aRunInvocation(base, "/opt/h2a/bin.js");
  assert.equal(none.args.includes("--bare"), false);
  assert.equal(none.args.includes("--no-bare"), false);
  const bare = buildH2aRunInvocation({ ...base, bare: true }, "/opt/h2a/bin.js");
  assert.ok(bare.args.includes("--bare"));
  assert.equal(bare.args.includes("--no-bare"), false);
  const noBare = buildH2aRunInvocation({ ...base, bare: false }, "/opt/h2a/bin.js");
  assert.ok(noBare.args.includes("--no-bare"));
  assert.equal(noBare.args.includes("--bare"), false);
});

test("stdio tools/call exposes the same h2a_run contract", async () => {
  await withWorkspaceAsync(async ({ workspaceRoot, workspace, storeRoot }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let output = "";
    stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    const args = request(workspace);
    const done = runMcpStdio({
      root: storeRoot,
      workspaceRoot,
      stdin,
      stdout,
      stderr,
      runExecutor: (req) => runtimeResult(req)
    });
    stdin.end(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "h2a_run", arguments: args }
      })}\n`
    );
    await done;

    const response = JSON.parse(output.trim());
    assert.equal(response.id, 7);
    assert.equal(response.result.isError, false);
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(payload.apiVersion, H2A_RUN_API_VERSION);
    assert.equal(payload.session.tmuxSession, "h2a-review-worker");
  });
});

test("h2a_run rejects unknown fields, unsafe workspaces and invalid combinations", () => {
  withWorkspace(({ workspaceRoot, workspace }) => {
    assert.throws(
      () =>
        validateH2aRunRequest(
          request(workspace, { surprise: true }),
          workspaceRoot
        ),
      /unknown field.*surprise/i
    );
    assert.throws(
      () => validateH2aRunRequest(request("relative/path"), workspaceRoot),
      /must be absolute/i
    );
    withUnsafeTemporaryWorkspace(({ workspaceRoot: unsafeRoot, workspace: unsafeWorkspace }) => {
      assert.throws(
        () => validateH2aRunRequest(request(unsafeWorkspace), unsafeRoot),
        /may not be under the OS temporary directory/i
      );
    });
    assert.throws(
      () =>
        validateH2aRunRequest(
          request(workspace, { background: false }),
          workspaceRoot
        ),
      /background.*must be true/i
    );
    assert.throws(
      () =>
        validateH2aRunRequest(
          request(workspace, { headless: true, h2aSidecar: true }),
          workspaceRoot
        ),
      /headless.*sidecar/i
    );
    assert.throws(
      () =>
        validateH2aRunRequest(
          request(workspace, { gateway: "required" }),
          workspaceRoot
        ),
      /required.*unsupported for codex/i
    );
    assert.throws(
      () =>
        validateH2aRunRequest(
          request(workspace, {
            profile: "agy",
            headless: false,
            gateway: "required",
            effort: "high"
          }),
          workspaceRoot
        ),
      /required.*unsupported for agy/i
    );
    assert.throws(
      () =>
        validateH2aRunRequest(
          request(workspace, {
            profile: "muse",
            headless: false,
            gateway: "required"
          }),
          workspaceRoot
        ),
      /required.*unsupported for muse/i
    );
    assert.throws(
      () =>
        validateH2aRunRequest(
          request(workspace, {
            profile: "vibe",
            headless: false,
            gateway: "required"
          }),
          workspaceRoot
        ),
      /required.*unsupported for vibe/i
    );
    assert.throws(
      () =>
        validateH2aRunRequest(
          request(workspace, {
            profile: "agy",
            headless: false,
            gateway: "off",
            effort: "xhigh"
          }),
          workspaceRoot
        ),
      /agy.*effort.*low.*medium.*high/i
    );
    for (const profile of ["claude", "codex", "muse", "vibe"]) {
      assert.throws(
        () =>
          validateH2aRunRequest(
            request(workspace, { profile, agent: "stp" }),
            workspaceRoot
          ),
        /agent.*only.*profile agy/i
      );
    }
    assert.throws(
      () =>
        validateH2aRunRequest(
          request(workspace, {
            profile: "agy",
            gateway: "off",
            effort: "high",
            agent: "--unsafe"
          }),
          workspaceRoot
        ),
      /invalid.*agent/i
    );
  });
});

test("canonical invocation uses argv + stdin with no prompt in any argv token", () => {
  withWorkspace(({ workspaceRoot, workspace }) => {
    const req = validateH2aRunRequest(request(workspace), workspaceRoot);
    const invocation = buildH2aRunInvocation(req, "/opt/h2a/bin.js");

    assert.equal(invocation.command, process.execPath);
    assert.equal(invocation.cwd, workspace);
    assert.equal(invocation.input, req.prompt);
    assert.deepEqual(invocation.args, [
      "/opt/h2a/bin.js",
      "run",
      "codex",
      workspace,
      "--no-attach",
      "--background",
      "--json",
      "--name",
      "review-worker",
      "--prompt-stdin",
      "--no-h2a",
      "--no-gw",
      "--model",
      "gpt-5.6-terra",
      "--effort",
      "xhigh",
      "--headless"
    ]);
    assert.equal(invocation.args.includes(req.prompt), false);
  });
});

test("canonical AGY run-once invocation is direct and keeps the prompt on stdin", () => {
  withWorkspace(({ workspaceRoot, workspace }) => {
    const req = validateH2aRunRequest(
      request(workspace, {
        profile: "agy",
        name: "gemini-review",
        headless: true,
        h2aSidecar: false,
        agent: "stp",
        model: "gemini-3.7-flash-high",
        effort: "high"
      }),
      workspaceRoot
    );
    const invocation = buildH2aRunInvocation(req, "/opt/h2a/bin.js");

    assert.equal(invocation.input, req.prompt);
    assert.deepEqual(invocation.args, [
      "/opt/h2a/bin.js",
      "run",
      "agy",
      workspace,
      "--no-attach",
      "--background",
      "--json",
      "--name",
      "gemini-review",
      "--prompt-stdin",
      "--no-h2a",
      "--no-gw",
      "--agent",
      "stp",
      "--model",
      "gemini-3.7-flash-high",
      "--effort",
      "high",
      "--headless",
      "--launch-budget-ms",
      "240000"
    ]);
    assert.equal(invocation.args.includes(req.prompt), false);
  });
});

test("subprocess bridge sets shell:false and fails closed on API/runtime skew", () => {
  withWorkspace(({ workspaceRoot, workspace }) => {
    const req = validateH2aRunRequest(request(workspace), workspaceRoot);
    let observed;
    const valid = executeH2aRunWithSpawn(req, (command, args, options) => {
      observed = { command, args, options };
      return {
        status: 0,
        stdout: JSON.stringify(runtimeResult(req)),
        stderr: ""
      };
    });
    assert.equal(valid.session.pid, 4242);
    assert.equal(observed.options.shell, false);
    assert.equal(observed.options.input, req.prompt);
    assert.equal(observed.args.includes(req.prompt), false);

    executeH2aRunWithSpawn(req, (_command, args, options) => {
      assert.equal(args.includes("--delegation-origin"), false);
      assert.match(options.env.H2A_RUN_LAUNCH_TOKEN, /^[0-9a-f-]{36}$/);
      assert.equal(options.env.H2A_DELEGATION_ORIGIN, undefined);
      return { status: 0, stdout: JSON.stringify(runtimeResult(req)), stderr: "" };
    });

    assert.throws(
      () =>
        executeH2aRunWithSpawn(req, () => ({
          status: 0,
          stdout: JSON.stringify(
            runtimeResult(req, { apiVersion: "h2a.run/v999" })
          ),
          stderr: ""
        })),
      /incompatible h2a runtime/i
    );
    assert.throws(
      () =>
        executeH2aRunWithSpawn(req, () => ({
          status: 0,
          stdout: JSON.stringify(
            runtimeResult(req, { runtimeVersion: undefined })
          ),
          stderr: ""
        })),
      /incompatible h2a runtime/i
    );
    const claudeRequired = {
      ...req,
      profile: "claude",
      gateway: "required"
    };
    assert.throws(
      () =>
        executeH2aRunWithSpawn(claudeRequired, () => ({
          status: 0,
          stdout: JSON.stringify(
            runtimeResult(claudeRequired, {
              session: {
                ...runtimeResult(claudeRequired).session,
                gateway: "direct"
              }
            })
          ),
          stderr: ""
        })),
      /incompatible h2a runtime/i
    );
    const agyAuto = validateH2aRunRequest(
      request(workspace, {
        profile: "agy",
        agent: "stp",
        model: "gemini-3.7-flash-high",
        effort: "high",
        gateway: "auto"
      }),
      workspaceRoot
    );
    assert.throws(
      () =>
        executeH2aRunWithSpawn(agyAuto, () => ({
          status: 0,
          stdout: JSON.stringify(
            runtimeResult(agyAuto, {
              session: {
                ...runtimeResult(agyAuto).session,
                gateway: "gateway"
              }
            })
          ),
          stderr: ""
        })),
      /incompatible h2a runtime/i
    );
    assert.throws(
      () =>
        executeH2aRunWithSpawn(req, () => ({
          status: 0,
          stdout: JSON.stringify(runtimeResult(req, { session: {
            ...runtimeResult(req).session,
            pid: undefined
          } })),
          stderr: ""
        })),
      /incompatible h2a runtime/i
    );
    assert.throws(
      () =>
        executeH2aRunWithSpawn(req, () => ({
          status: 0,
          stdout: JSON.stringify(runtimeResult(req, { session: {
            ...runtimeResult(req).session,
            pane: undefined
          } })),
          stderr: ""
        })),
      /incompatible h2a runtime/i
    );
  });
});

test("h2a_run accepts a native-terminal-host result that carries no tmux pane", () => {
  withWorkspace(({ workspaceRoot, workspace }) => {
    // A native session is keyed by name, not a tmux pane, so the runtime omits
    // `session.pane` and stamps `host: "native"`. The launch DID start; the MCP
    // contract must accept it instead of rejecting a valid started session.
    const req = validateH2aRunRequest(
      request(workspace, { headless: false, h2aSidecar: true }),
      workspaceRoot
    );
    const base = runtimeResult(req);
    const { pane, ...nativeSession } = base.session;
    void pane;
    const out = executeH2aRunWithSpawn(req, () => ({
      status: 0,
      stdout: JSON.stringify({
        ...base,
        session: { ...nativeSession, host: "native" }
      }),
      stderr: ""
    }));
    assert.equal(out.ok, true);
    assert.equal(out.session.host, "native");
    assert.equal(out.session.pane, undefined);
  });

  withWorkspace(({ workspaceRoot, workspace }) => {
    // An unrecognized host value is rejected even with a well-formed tmux pane,
    // so a future host cannot silently pass the started-session contract.
    const req = validateH2aRunRequest(request(workspace), workspaceRoot);
    const base = runtimeResult(req);
    assert.throws(
      () =>
        executeH2aRunWithSpawn(req, () => ({
          status: 0,
          stdout: JSON.stringify({
            ...base,
            session: { ...base.session, host: "quantum" }
          }),
          stderr: ""
        })),
      /incompatible h2a runtime/i
    );
  });
});

test("duplicate-name runtime refusal is surfaced as an error, never success", () => {
  withWorkspace(({ workspaceRoot, workspace }) => {
    const req = validateH2aRunRequest(request(workspace), workspaceRoot);
    assert.throws(
      () =>
        executeH2aRunWithSpawn(req, () => ({
          status: 1,
          stdout: "",
          stderr:
            "[h2a] local session review-worker already exists; no new codex was started."
        })),
      /already exists.*no new codex was started/i
    );
  });
});

test("timeout before session creation reports that retry is safe", () => {
  withWorkspace(({ workspaceRoot, workspace }) => {
    const req = validateH2aRunRequest(request(workspace), workspaceRoot);
    const timeout = new Error("timed out");
    timeout.code = "ETIMEDOUT";
    const result = executeH2aRunWithSpawn(req, () => ({
      status: null,
      stdout: "",
      stderr:
        '[h2a] h2a.run.phase/v1 {"launchId":"review-worker","phase":"pre-creation"}\n',
      error: timeout
    }));
    assert.deepEqual(result, {
      error: "h2a_run: launch status unknown after runtime timeout",
      state: "unknown",
      launchId: "review-worker",
      retrySafe: true
    });
  });
});

test("timeout after session creation was attempted forbids blind retry", () => {
  withWorkspace(({ workspaceRoot, workspace }) => {
    const req = validateH2aRunRequest(request(workspace), workspaceRoot);
    const timeout = new Error("timed out");
    timeout.code = "ETIMEDOUT";
    const result = executeH2aRunWithSpawn(req, () => ({
      status: null,
      stdout: "",
      stderr:
        '[h2a] h2a.run.phase/v1 {"launchId":"review-worker","phase":"pre-creation"}\n' +
        '[h2a] h2a.run.phase/v1 {"launchId":"review-worker","phase":"creation-attempted"}\n',
      error: timeout
    }));
    assert.deepEqual(result, {
      error: "h2a_run: launch status unknown after runtime timeout",
      state: "unknown",
      launchId: "review-worker",
      retrySafe: false
    });
  });
});

test("profile launch budgets should include readiness, paste, activity and cleanup", () => {
 withWorkspace(({workspaceRoot,workspace})=>{
  for(const [profile,expected] of [["codex",270000],["muse",270000],["claude",180000],["agy",240000]]){
   const req=validateH2aRunRequest({...request(workspace),profile,effort:"high"},workspaceRoot);
   executeH2aRunWithSpawn(req,(_command,_args,options)=>{
    assert.equal(options.timeout,expected);
    return {status:0,stdout:JSON.stringify(runtimeResult(req)),stderr:""};
   });
  }
 });
});

test("timeout cleanup receipt should be fenced to this attempt without inviting duplicate work", () => {
 withWorkspace(({workspaceRoot,workspace})=>{
  const req=validateH2aRunRequest(request(workspace),workspaceRoot);
  const invoke=(tokenMatches)=>executeH2aRunWithSpawn(req,(_command,_args,options)=>{
   const dir=join(workspace,".h2a","runs",req.name);mkdirSync(dir,{recursive:true});
   writeFileSync(join(dir,"launch.json"),JSON.stringify({state:"stopped",token:tokenMatches?options.env.H2A_RUN_LAUNCH_TOKEN:"previous-attempt"}));
   const error=Object.assign(new Error("timeout"),{code:"ETIMEDOUT"});
   return {status:null,stdout:"",stderr:'[h2a] h2a.run.phase/v1 {"launchId":"review-worker","phase":"creation-attempted"}\n',error};
  });
  assert.equal(invoke(false).state,"unknown");
  assert.deepEqual(invoke(true),{error:"h2a_run: runtime timed out; the owned launch was stopped",state:"stopped",launchId:req.name,retrySafe:false});
 });
});

test("a verified provider-blocked failure should retain delivery and cleanup evidence",()=>{
 withWorkspace(({workspaceRoot,workspace})=>{
  const req=validateH2aRunRequest(request(workspace),workspaceRoot);
  const failure={kind:"h2a.run.failure",version:1,state:"provider-blocked",launchId:req.name,error:"quota",stopped:true,retrySafe:false,prompt:{delivered:true}};
  assert.deepEqual(executeH2aRunWithSpawn(req,()=>({status:1,stdout:JSON.stringify(failure),stderr:"quota"})),failure);
  assert.throws(()=>executeH2aRunWithSpawn(req,()=>({status:1,stdout:JSON.stringify({...failure,launchId:"other-worker"}),stderr:"quota"})),/exit 1.*quota/);
 });
});

test("h2a_run accepts --model gemini-4-carbon on agy, refuses effort max for it, and resolves claude-fable-5-2 and its alias", () => {
  withWorkspace(({ workspaceRoot, workspace }) => {
    const carbonReq = validateH2aRunRequest(
      request(workspace, {
        profile: "agy",
        name: "carbon-worker",
        model: "gemini-4-carbon",
        effort: "high",
      }),
      workspaceRoot,
    );
    assert.equal(carbonReq.model, "gemini-4-carbon");
    assert.equal(carbonReq.effort, "high");
    const carbonInv = buildH2aRunInvocation(carbonReq, "/opt/h2a/bin.js");
    assert.ok(carbonInv.args.includes("gemini-4-carbon"));

    for (const [embeddedModel, expectedModel, expectedEffort] of [
      ["gemini-4-carbon-high", "gemini-4-carbon", "high"],
      ["gemini-4-carbon-low", "gemini-4-carbon", "low"],
      ["gemini-4-argon-high", "gemini-4-argon-high", "high"],
      ["gemini-4-argon-low", "gemini-4-argon-low", "low"],
    ]) {
      const embeddedReq = validateH2aRunRequest(
        request(workspace, {
          profile: "agy",
          name: "embedded-worker",
          model: embeddedModel,
          effort: undefined,
        }),
        workspaceRoot,
      );
      assert.equal(embeddedReq.model, expectedModel);
      assert.equal(embeddedReq.effort, expectedEffort);
      const embeddedInv = buildH2aRunInvocation(embeddedReq, "/opt/h2a/bin.js");
      assert.ok(embeddedInv.args.includes(expectedModel));
      assert.ok(embeddedInv.args.includes(expectedEffort));
    }

    assert.throws(
      () =>
        validateH2aRunRequest(
          request(workspace, {
            profile: "agy",
            name: "carbon-max-worker",
            model: "gemini-4-carbon",
            effort: "max",
          }),
          workspaceRoot,
        ),
      /gemini-4-carbon.*low\|medium\|high.*max/i,
    );

    for (const model of ["claude-fable-5-2", "fable-5.2", "fable-5-2", "fable"]) {
      const fableReq = validateH2aRunRequest(
        request(workspace, {
          profile: "claude",
          name: "fable-worker",
          model,
          effort: "high",
        }),
        workspaceRoot,
      );
      assert.equal(fableReq.model, "claude-fable-5-2");
      const fableInv = buildH2aRunInvocation(fableReq, "/opt/h2a/bin.js");
      assert.ok(fableInv.args.includes("claude-fable-5-2"));
    }
  });
});

function gitFixture(cwd, args) {
  const r = spawnSync("git", ["-c", "user.name=h2a-test", "-c", "user.email=h2a-test@example.invalid", ...args], {
    cwd, encoding: "utf8", timeout: 10_000,
  });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

test("h2a_run outside-startup refusal carries code, paths and remediation, and stays strict (#930)", (t) => {
  if (spawnSync("git", ["--version"], { encoding: "utf8", timeout: 10_000 }).status !== 0) {
    t.skip("git unavailable");
    return;
  }
  withWorkspace(({ workspaceRoot }) => {
    const base = mkdtempSync(join(workspaceRoot, "tmp", ".h2a-scope930-"));
    try {
      const startup = join(base, "startup");
      mkdirSync(startup, { recursive: true });
      gitFixture(startup, ["init", "-q"]);
      writeFileSync(join(startup, "seed.txt"), "seed\n", "utf8");
      gitFixture(startup, ["add", "."]);
      gitFixture(startup, ["commit", "-qm", "init"]);
      const sibling = join(base, "sibling-wt");
      gitFixture(startup, ["worktree", "add", "-q", "--detach", sibling]);
      const realStartup = realpathSync(startup);
      const locked = (target, extra) => {
        assert.throws(
          () => validateH2aRunRequest(request(target), startup),
          (error) => {
            assert.equal(error.code, "workspace-outside-startup");
            assert.match(error.message, /must stay within the MCP startup workspace/);
            assert.ok(error.message.includes(realpathSync(target)), error.message);
            assert.ok(error.message.includes(realStartup), error.message);
            assert.ok(error.message.includes(`git worktree add '${realStartup}/tmp/worktrees/<slug>'`), error.message);
            extra(error.message);
            return true;
          },
        );
      };
      // Sibling linked worktree of the SAME repository: still refused, and the
      // refusal says the location is refused, not the repository (#930).
      locked(sibling, (message) => {
        assert.match(message, /linked worktree of the same repository/);
        assert.match(message, /same git common dir/);
        assert.match(message, /location is refused, not the repository/);
      });
      // Nested foreign repository inside the sibling worktree: still refused,
      // with no same-repository claim for the foreign tree.
      const nestedForeign = join(sibling, "foreign");
      mkdirSync(nestedForeign, { recursive: true });
      gitFixture(nestedForeign, ["init", "-q"]);
      locked(nestedForeign, (message) => {
        assert.doesNotMatch(message, /same repository/);
      });
      // Plain outside directory and a foreign repo outside the startup tree:
      // still refused, coded, remediation named, no same-repository claim.
      const plainOutside = join(base, "plain-outside");
      mkdirSync(plainOutside, { recursive: true });
      locked(plainOutside, (message) => {
        assert.doesNotMatch(message, /same repository/);
      });
      const foreignRoot = join(base, "foreign-root");
      mkdirSync(foreignRoot, { recursive: true });
      gitFixture(foreignRoot, ["init", "-q"]);
      const foreignDeep = join(foreignRoot, "deep");
      mkdirSync(foreignDeep, { recursive: true });
      locked(foreignDeep, (message) => {
        assert.doesNotMatch(message, /same repository/);
      });
      // Positive controls: the remediation location and ordinary in-startup
      // subdirectories stay accepted — strictness did not widen or narrow.
      const remediation = join(startup, "tmp", "worktrees", "lot1");
      mkdirSync(remediation, { recursive: true });
      assert.equal(validateH2aRunRequest(request(remediation), startup).workspace, realpathSync(remediation));
      const inside = join(startup, "sub");
      mkdirSync(inside, { recursive: true });
      assert.equal(validateH2aRunRequest(request(inside), startup).workspace, realpathSync(inside));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

test("h2a_run outside-startup probe failures fall back to the base message (#930)", () => {
  withWorkspace(({ workspaceRoot }) => {
    const base = mkdtempSync(join(workspaceRoot, "tmp", ".h2a-scope930-probe-"));
    try {
      const startup = join(base, "startup");
      mkdirSync(join(startup, ".git"), { recursive: true });
      const realStartup = realpathSync(startup);
      // A gitdir whose relative commondir points back at the startup common
      // dir: a readable `.git` file using it claims the same repository.
      const fakeGitDir = join(startup, ".git", "worktrees", "fake");
      mkdirSync(fakeGitDir, { recursive: true });
      writeFileSync(join(fakeGitDir, "commondir"), "../..\n", "utf8");
      const refusal = (target) => {
        try {
          validateH2aRunRequest(request(target), startup);
        } catch (error) {
          assert.equal(error.code, "workspace-outside-startup");
          assert.match(error.message, /must stay within the MCP startup workspace/);
          assert.ok(error.message.includes(`git worktree add '${realStartup}/tmp/worktrees/<slug>'`), error.message);
          return error;
        }
        assert.fail(`expected refusal for ${target}`);
      };
      const baseOnly = (target) => {
        const error = refusal(target);
        assert.doesNotMatch(error.message, /same repository/);
        assert.doesNotMatch(error.message, /Note:/);
        return error;
      };
      // Positive control: the readable handmade linked worktree claims the
      // same repository (relative commondir), so the failures below bite.
      const linked = join(base, "linked");
      mkdirSync(linked, { recursive: true });
      writeFileSync(join(linked, ".git"), `gitdir: ${fakeGitDir}\n`, "utf8");
      assert.match(refusal(linked).message, /linked worktree of the same repository/);
      // Unreadable `.git` file: skipped as root, where mode bits do not bite.
      if (!(typeof process.getuid === "function" && process.getuid() === 0)) {
        const unreadable = join(base, "unreadable");
        mkdirSync(unreadable, { recursive: true });
        const unreadableGit = join(unreadable, ".git");
        writeFileSync(unreadableGit, `gitdir: ${fakeGitDir}\n`, "utf8");
        chmodSync(unreadableGit, 0o000);
        try {
          baseOnly(unreadable);
        } finally {
          chmodSync(unreadableGit, 0o644);
        }
      }
      // Malformed gitdir line.
      const malformed = join(base, "malformed");
      mkdirSync(malformed, { recursive: true });
      writeFileSync(join(malformed, ".git"), "this is not a gitdir line\n", "utf8");
      baseOnly(malformed);
      // Missing commondir in the pointed-to git dir.
      const noCommonDir = join(startup, ".git", "worktrees", "no-common");
      mkdirSync(noCommonDir, { recursive: true });
      const missingCommon = join(base, "missing-common");
      mkdirSync(missingCommon, { recursive: true });
      writeFileSync(join(missingCommon, ".git"), `gitdir: ${noCommonDir}\n`, "utf8");
      baseOnly(missingCommon);
      // Control characters in a displayed path are escaped, never raw.
      const control = join(base, "bad\nname");
      mkdirSync(control, { recursive: true });
      const controlError = baseOnly(control);
      assert.ok(controlError.message.includes("\\u000a"), controlError.message);
      assert.ok(!controlError.message.includes("\n"), controlError.message);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

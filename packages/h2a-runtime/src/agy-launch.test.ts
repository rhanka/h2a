import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  start: vi.fn(), headless: vi.fn(), pid: vi.fn(), stop: vi.fn(), complete: vi.fn(),
  delivery: vi.fn(), central: vi.fn(), sidecar: vi.fn(), hostCommand: vi.fn(),
  refreshPaneConvId: vi.fn(),
  // The fake host's own state: a session is released only when its stop really
  // kills it, so a stop that merely *claims* success stays detectable.
  released: false, stopReleased: true, stopOk: true, created: false, hostUnknown: false,
}));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return {...fs, readFileSync: (path: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) =>
    path === 0 ? "review witness" : (fs.readFileSync as Function)(path,...args)};
});
vi.mock("./central-mcp.js", () => ({ prepareCentralMcpForLaunch: fake.central }));
vi.mock("./onboarding-core.js", async original => ({
  ...await original<object>(),
  inspectAgyAgentsSliceSync: () => ({ ok: true }),
  withAgyStartQueueSync: (start: () => { result: unknown }) => start().result,
}));
vi.mock("./run-trust.js", async original => ({
  ...await original<typeof import("./run-trust.js")>(),
  // The fixture already trusts the workspace. Keep the real trust checks and skip the mutation lock.
  ensureRunWorkspaceTrustSync: () => undefined,
}));
vi.mock("./launch-guard.js", () => ({ startLaunchGuard: () => ({ stop: fake.stop, complete: fake.complete }) }));
vi.mock("./registry.js", async original => ({...await original<object>(), enrollFromRun: vi.fn()}));
vi.mock("./pane-session.js", async original => ({
  ...await original<typeof import("./pane-session.js")>(),
  refreshPaneConvId: fake.refreshPaneConvId,
}));
vi.mock("./prompt-delivery.js", async original => ({...await original<object>(), deliverInitialPrompt: fake.delivery}));
vi.mock("./tmux.js", async original => ({
  ...await original<object>(), tmuxAvailable: () => true, existingLocalSessionSlugs: () => [],
  ensureManagedTmuxProfile: () => {}, startLocalSession: fake.start, startHeadlessSession: fake.headless,
  startH2aWindowVerified: fake.sidecar,
  // The pane pids describe the live host: they vanish only when its stop really
  // released the session, never because a caller asserted it did.
  localSessionPanePid: (pane: string) => fake.released ? undefined : fake.pid(pane),
  localSessionPresent: () => fake.hostUnknown ? undefined : !fake.released,
  paneWorkerPid: () => undefined, killLocalSession: fake.stop,
  ownedTmuxSessionsLeftToStop: <T,>(sessions: ReadonlyArray<T>) => [...sessions],
}));
vi.mock("./native-host.js", async original => ({
  ...await original<object>(), nativeHostAvailable: () => ({ok:true}), preflightNativeLaunch: () => {},
  // The fake native host is empty until this launch created its session, and it
  // only reports the session gone once the session was really released.
  nativeSessionState: () => fake.hostUnknown ? { state: "unknown", reason: "fixture host unreachable" }
    : fake.created && !fake.released
    ? { state: "found", session: { status: "running", generation: "fixture", incarnation: "fixture",
        pid: process.pid, socketPath: join(dir, "fixture.sock") } }
    : { state: "absent" },
  startNativeSession: fake.start,
  nativeSessionStateAsync: async () => ({state:"absent"}),
  startNativeSessionSingleShot: fake.start,
  startNativeHeadlessSession: fake.headless, nativeSessionPid: fake.pid, nativeWorkerPid: () => undefined,
  startNativeH2aSidecar: fake.sidecar,
  killNativeSessionTree: fake.stop,
}));
// Fail closed if a future wiring change attempts a real provider, host or process probe.
vi.mock("node:child_process", async original => ({...await original<object>(),
  spawnSync: fake.hostCommand,
}));

const { main } = await import("./index.js");
const { deliverInitialPrompt } = await vi.importActual<typeof import("./prompt-delivery.js")>("./prompt-delivery.js");
const central = await vi.importActual<typeof import("./central-mcp.js")>("./central-mcp.js");
const readiness = await vi.importActual<typeof import("./tmux.js")>("./tmux.js");
const { setH2aConfig } = await import("./config.js");
const { tabRunInvocation } = await import("./restore-plan.js");
const { renderTerminalScreen } = await import("./native-terminal/screen.js");
const { agyClaudeQuotaError } = await import("./agy-claude.js");
const diagnostic='AGY_ERROR {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h."}';
let dir: string;
let ws: string;
let servers: Server[];
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  dir=mkdtempSync(join(tmpdir(),"agy-launch-"));
  servers=[];
  ws=join(dir,"workspace");
  mkdirSync(ws,{recursive:true,mode:0o755});
  for(const key of ["HOME","XDG_RUNTIME_DIR","XDG_STATE_HOME","XDG_CONFIG_HOME","REMOTE_CLI_CONFIG_HOME","H2A_ROOT"]) vi.stubEnv(key,dir);
  mkdirSync(join(dir,".gemini","antigravity-cli"),{recursive:true,mode:0o700});
  writeFileSync(join(dir,".gemini","antigravity-cli","settings.json"),JSON.stringify({trustedWorkspaces:[realpathSync(ws)]}),{mode:0o600});
  mkdirSync(join(dir,"muse"),{recursive:true,mode:0o700});
  writeFileSync(join(dir,"muse","trust.json"),JSON.stringify({schema_version:1,projects:{[realpathSync(ws)]:{decision:"trusted"}}}),{mode:0o600});
  fake.start.mockReset().mockReturnValue({name:"h2a-agy-review",slug:"agy-review",agentPane:"%1"});
  fake.headless.mockReset().mockReturnValue({name:"h2a-agy-review",slug:"agy-review",agentPane:"%1"});
  fake.pid.mockReset().mockReturnValue(process.pid);
  fake.released = false;
  fake.created = false;
  fake.stopOk = true;
  fake.hostUnknown = false;
  fake.hostCommand.mockReset().mockImplementation((command: string) => {
    throw new Error(`unexpected real process: ${command}`);
  });
  fake.stopReleased = true;
  // A stop returns its own verdict; the host state above decides whether that
  // verdict is true, exactly like a real kill that can fail to release a pane.
  fake.stop.mockReset().mockImplementation(() => {
    if (fake.stopReleased) fake.released = true;
    return fake.stopOk;
  });
  fake.complete.mockReset();
  fake.central.mockReset();
  fake.sidecar.mockReset();
  fake.refreshPaneConvId.mockReset().mockReturnValue({ state: "unknown", reason: "fixture log not open yet" });
  fake.delivery.mockReset().mockReturnValue({state:"provider-blocked",reason:"quota",capture:diagnostic,waitedMs:1,evidence:"composer-text"});
  stdout=vi.spyOn(process.stdout,"write").mockImplementation(()=>true);
  stderr=vi.spyOn(process.stderr,"write").mockImplementation(()=>true);
  process.exitCode=0;
});
afterEach(async () => {
  stdout.mockRestore(); stderr.mockRestore(); vi.unstubAllEnvs();
  process.exitCode=0;
  await Promise.all(servers.map(server => new Promise<void>(resolve => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  })));
  rmSync(dir,{recursive:true,force:true});
});
describe.each(["native", "tmux"])("Muse bookkeeping on a fake %s host", host => {
  async function launchMuse(headless = false) {
    vi.stubEnv("H2A_SESSION_HOST", host);
    await main([process.execPath, "h2a", "run", "muse", ws, "--name", "muse-fixture",
      "--prompt-stdin", "--background", "--no-attach", "--no-gw", "--json",
      ...(headless ? ["--headless", "--no-h2a"] : ["--h2a"])]);
    return JSON.parse(stdout.mock.calls.map(call => String(call[0])).join(""));
  }

  beforeEach(() => {
    const session = { name: "h2a-muse-fixture", slug: "muse-fixture", agentPane: "%1" };
    fake.start.mockImplementation((_profile, _command, _cwd, _args, _label, options) => {
      fake.created = true;
      if (host === "native") options.beforeCreate({ name: session.name, socketPath: join(dir, "fixture.sock") });
      return session;
    });
    fake.headless.mockImplementation(() => { fake.created = true; return session; });
    fake.central.mockResolvedValue({ status: "degraded", reason: "fixture central timed out" });
    fake.delivery.mockReturnValue({ state: "working", waitedMs: 1, cpuDeltaMs: 50 });
  });

  it("refuses a headless muse launch in a never-trusted folder, loudly and non-zero, starting nothing", async () => {
    vi.stubEnv("H2A_SESSION_HOST", host);
    const untrusted = join(dir, "never-trusted");
    mkdirSync(untrusted, { recursive: true, mode: 0o755 });
    await main([process.execPath, "h2a", "run", "muse", untrusted, "--name", "muse-untrusted",
      "--prompt-stdin", "--background", "--no-attach", "--no-gw", "--json", "--headless", "--no-h2a"]);
    const out = JSON.parse(stdout.mock.calls.map(call => String(call[0])).join(""));
    expect(out.kind).toBe("h2a.run.failure");
    expect(out.code).toBe("cli-workspace-not-trusted");
    expect(out.error).toBe(`muse does not trust workspace ${realpathSync(untrusted)}`);
    expect(out.hint).toContain(`h2a trust muse ${realpathSync(untrusted)}`);
    expect(process.exitCode).toBe(1);
    expect(stderr.mock.calls.map(call => String(call[0])).join("")).toContain("does not trust workspace");
    expect(fake.created).toBe(false);
    expect(fake.start).not.toHaveBeenCalled();
    expect(fake.headless).not.toHaveBeenCalled();
  });

  it("starts a non-headless muse launch in a never-trusted folder (Muse keeps its own consent flow)", async () => {
    vi.stubEnv("H2A_SESSION_HOST", host);
    const untrusted = join(dir, "never-trusted-interactive");
    mkdirSync(untrusted, { recursive: true, mode: 0o755 });
    await main([process.execPath, "h2a", "run", "muse", untrusted, "--name", "muse-interactive",
      "--prompt-stdin", "--background", "--no-attach", "--no-gw", "--json", "--no-h2a"]);
    const out = JSON.parse(stdout.mock.calls.map(call => String(call[0])).join(""));
    expect(out.code, JSON.stringify(out)).not.toBe("cli-workspace-not-trusted");
    expect(out.state, JSON.stringify(out)).toBe("started");
    expect(process.exitCode).toBe(0);
    expect(fake.start).toHaveBeenCalledTimes(1);
    expect(fake.headless).not.toHaveBeenCalled();
  });

  it("probes for a conversation at background launch with the attached terminal disabled", async () => {
    vi.stubEnv("H2A_SESSION_HOST", host);
    fake.start.mockImplementationOnce(() => {
      fake.created = true;
      return { name: "h2a-muse-fixture", slug: "muse-fixture", agentPane: "%1" };
    });
    await main([process.execPath, "h2a", "run", "muse", ws, "--name", "muse-fixture",
      "--background", "--no-attach", "--no-attached-terminal", "--no-gw", "--no-h2a"]);
    expect(process.exitCode).toBe(0);
    expect(fake.start).toHaveBeenCalledTimes(1);
    expect(fake.refreshPaneConvId).toHaveBeenCalledExactlyOnceWith(
      { id: "muse-fixture", tool: "muse", cwd: ws, pid: process.pid }, [process.pid],
    );
  });

  if (host === "tmux") {
    const sidecarCommand = "h2a mcp-serve --auto-open --host Muse";
    const sidecarEntry = fileURLToPath(new URL("../../h2a/dist/bin.js", import.meta.url));

    async function fixtureCentral(answers: boolean) {
      const generation = "fixture-central";
      const requests: string[] = [];
      const server = createServer((request, response) => {
        requests.push(request.url!);
        if (!answers) return;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ generation }));
      });
      servers.push(server);
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
      const runtimeBase = join(dir, "run");
      mkdirSync(join(runtimeBase, "h2a-mcp-central"), { recursive: true, mode: 0o700 });
      writeFileSync(join(runtimeBase, "h2a-mcp-central", "marker.json"), JSON.stringify({
        endpoint, generation, pid: process.pid, startedAt: new Date(0).toISOString(), token: "fixture-token",
      }), { mode: 0o600 });
      setH2aConfig({ enabled: true, command: sidecarCommand, central: { enabled: true, endpoint } });
      vi.stubEnv(central.H2A_MCP_CENTRAL_ENV, undefined);
      vi.stubEnv(central.H2A_MCP_CENTRAL_ENDPOINT_ENV, undefined);
      fake.central.mockImplementation(options => central.prepareCentralMcpForLaunch({ ...options, paths: { runtimeBase } }));
      return { requests };
    }

    function sidecarPane(opensSession: boolean) {
      let child: ChildProcess | undefined;
      let closed: Promise<void> | undefined;
      let diagnostics = "";
      fake.hostCommand.mockImplementation((command: string, argv: string[]) => {
        if (command === "bash") return { status: 0 };
        if (command !== "tmux") throw new Error(`unexpected process: ${command}`);
        if (argv[0] === "display") {
          if (argv[3] !== "%2" || !opensSession) return { status: 0, stdout: `${process.pid}\n` };
          if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return { status: 1, stdout: "" };
          return { status: 0, stdout: `${child.pid}\n` };
        }
        if (argv[0] === "new-window") {
          const line = argv.at(-2);
          expect(line).toBe(sidecarCommand);
          if (opensSession) {
            const env = { ...process.env };
            delete env.TMUX;
            delete env.TMUX_PANE;
            for (const [index, arg] of argv.entries()) {
              if (arg !== "-e") continue;
              const assignment = argv[index + 1]!;
              const separator = assignment.indexOf("=");
              env[assignment.slice(0, separator)] = assignment.slice(separator + 1);
            }
            // Keep stdin open without an initialize frame, as in a tmux sidecar
            // pane. The CLI must skip the central handshake and publish its ACK.
            const processInPane = spawn(process.execPath, [sidecarEntry, ...line!.split(" ").slice(1)], {
              cwd: argv[argv.indexOf("-c") + 1],
              env,
              stdio: ["pipe", "ignore", "pipe"],
            });
            child = processInPane;
            processInPane.stderr.on("data", chunk => { diagnostics += String(chunk); });
            processInPane.on("error", error => { diagnostics += error.message; });
            closed = new Promise<void>(resolve => processInPane.once("close", () => resolve()));
          }
          return { status: 0, stdout: "%2\n" };
        }
        return { status: 0, stdout: "" };
      });
      fake.sidecar.mockImplementation((name, cwd, command, pane, output, options) =>
        readiness.startH2aWindowVerified(name, cwd, command, pane, output, opensSession ? options : { ...options, attempts: 2 }));
      return {
        pid: () => child?.pid,
        diagnostics: () => diagnostics,
        async stop() {
          child?.kill("SIGKILL");
          await closed;
        },
      };
    }

    it.each([true, false])("accepts the real sidecar ACK without contacting central (central answers: %s)", { timeout: 25_000 }, async answers => {
      const { requests } = await fixtureCentral(answers);
      const sidecar = sidecarPane(true);
      try {
        const result = await launchMuse();
        expect(requests).toEqual(["/_h2a-central/ping"]);
        expect(await fake.central.mock.results[0]!.value).toMatchObject({
          status: answers ? "central" : "degraded",
        });
        expect(result.state, JSON.stringify(result) + "\n" + sidecar.diagnostics()).toBe("started");
        expect(sidecar.pid()).toBeTypeOf("number");
        expect(await fake.sidecar.mock.results[0]!.value).toEqual({ pane: "%2", pid: sidecar.pid() });
        expect(fake.stop).not.toHaveBeenCalled();
      } finally {
        await sidecar.stop();
      }
    });

    it("reports a sidecar that never acknowledges as an ACK timeout, not a central cause", async () => {
      const { requests } = await fixtureCentral(false);
      sidecarPane(false);
      const result = await launchMuse();
      expect(requests).toEqual(["/_h2a-central/ping"]);
      expect(result).toMatchObject({ kind: "h2a.run.failure", launchId: "muse-fixture",
        state: "stopped", code: "launch-sidecar-unready", step: "ack-timeout",
        stopped: true, retrySafe: false, prompt: { delivered: false } });
      expect(result.error).toContain("waiting for correlated readiness ACK");
      expect(fake.stop).toHaveBeenCalledTimes(1);
      expect(fake.delivery).not.toHaveBeenCalled();
    });
  }

  it("reports an agent that dies during readiness with its own code, not a sidecar failure", async () => {
    fake.sidecar.mockImplementation((...args: unknown[]) => {
      const options = args.at(-1) as { onFailure?: (failure: unknown) => void } | undefined;
      options?.onFailure?.({ step: "agent-exited", detail: "the agent pane exited while the sidecar was becoming ready" });
      return false;
    });
    const result = await launchMuse();
    expect(result).toMatchObject({ kind: "h2a.run.failure", version: 1, code: "launch-agent-exited",
      step: "agent-exited", state: "stopped", stopped: true, retrySafe: false, prompt: { delivered: false } });
    expect(result.code).not.toBe("launch-sidecar-unready");
    expect(fake.stop).toHaveBeenCalledTimes(1);
    expect(fake.delivery).not.toHaveBeenCalled();
  });

  it.each([true, false])("reports the unverified agent pid as a typed rollback (%s stopped)", async stopped => {
    fake.sidecar.mockReturnValue({ pane: "%2", pid: process.pid });
    // The pane is attested once while the guard is armed, then unprovable.
    if (host === "tmux") fake.pid.mockReturnValueOnce(process.pid);
    fake.pid.mockReturnValue(undefined);
    fake.stopOk = stopped;
    fake.stopReleased = stopped;
    const result = await launchMuse();
    expect(result).toMatchObject({ kind: "h2a.run.failure", version: 1, launchId: "muse-fixture",
      code: "launch-pid-unverified", step: "pid-unverified",
      state: stopped ? "stopped" : "unknown", stopped, retrySafe: false });
    expect(result.error).toContain("could not verify the agent pane pid");
    expect(fake.stop).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it.each([false, true])("does not claim stopped after a successful stop with release unproven (host unknown: %s)", async unknown => {
    fake.sidecar.mockReturnValue(false);
    fake.stop.mockImplementation(() => {
      fake.hostUnknown = unknown;
      return true;
    });
    const result = await launchMuse();
    expect(result).toMatchObject({ code: "launch-sidecar-unready", state: "unknown", stopped: false });
    expect(result.error).toContain("could not confirm the partial session stopped");
  });

  it("starts headless without waiting for the sidecar when central is unavailable", async () => {
    expect((await launchMuse(true)).state).toBe("started");
    expect(fake.central).toHaveBeenCalledTimes(1);
    expect(fake.headless).toHaveBeenCalledTimes(1);
    expect(fake.sidecar).not.toHaveBeenCalled();
    expect(fake.stop).not.toHaveBeenCalled();
    expect(fake.refreshPaneConvId).toHaveBeenCalledExactlyOnceWith(
      { id: "muse-fixture", tool: "muse", cwd: ws, pid: process.pid }, [process.pid],
    );
  });

  it("reports rollback when the started receipt cannot be published after brief delivery", async () => {
    fake.sidecar.mockReturnValue(true);
    fake.complete.mockImplementation(() => { throw new Error("fixture receipt write failed"); });
    const result = await launchMuse();
    expect(result).toMatchObject({ state: "stopped", code: "launch-receipt-failed", stopped: true,
      retrySafe: false, prompt: { delivered: true } });
    expect(result.error).toContain("fixture receipt write failed");
    expect(fake.stop).toHaveBeenCalledTimes(1);
  });
});

it("reports a Codex headless exit when the agent PID is gone", async () => {
  vi.stubEnv("H2A_SESSION_HOST", "native");
  const runDir = join(ws, ".h2a", "runs", "codex-fixture");
  const resultPath = join(runDir, "result.json");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(resultPath, JSON.stringify({ state: "done", exitCode: 0 }));
  fake.headless.mockImplementation(() => {
    expect(existsSync(resultPath)).toBe(false);
    return { name: "h2a-codex-fixture", slug: "codex-fixture" };
  });
  fake.pid.mockImplementation(() => {
    writeFileSync(join(runDir, "output.log"), "earlier output\nfixture provider error token=fixture-secret\n");
    writeFileSync(resultPath, JSON.stringify({ state: "failed", exitCode: 23 }));
    return undefined;
  });
  await main([process.execPath, "h2a", "run", "codex", ws, "--name", "codex-fixture",
    "--prompt-stdin", "--background", "--no-attach", "--no-h2a", "--no-gw", "--json", "--headless"]);
  const result = JSON.parse(stdout.mock.calls.map(call => String(call[0])).join(""));
  expect(result).toMatchObject({ kind: "h2a.run.failure", version: 1, state: "failed", exitCode: 23,
    launchId: "codex-fixture", error: "codex run failed (exit code 23): fixture provider error [REDACTED]",
    lastLine: "fixture provider error [REDACTED]" });
  expect(fake.stop).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

async function launch(host: string, headless = false, model = "claude-opus-5-5-high", role?: string) {
  vi.stubEnv("H2A_SESSION_HOST",host);
  await main([process.execPath,"h2a","run","agy",ws,"--name","agy-review","--model",model,
    "--prompt-stdin","--background","--no-attach","--no-h2a","--no-gw","--json",...(headless?["--headless"]:[]),
    ...(role ? ["--role", role] : [])]);
  return JSON.parse(stdout.mock.calls.map(call=>String(call[0])).join(""));
}
describe.each(["native","tmux"])("AGY launch on a fake %s host", host => {
  it.each(["fresh", "panel restore", "background"])("sets the detached display refresh hint for %s", async (mode) => {
    vi.stubEnv("H2A_SESSION_HOST", host);
    vi.stubEnv("H2A_SESSION_CLASS", undefined);
    if (mode === "fresh") fake.pid.mockReturnValue(undefined);
    const label = "agy-review";
    const restore = tabRunInvocation({
      cwd: ws, label, tool: "agy", sid: "3f2504e0-4f89-41d3-9a0c-0305e82c3302",
      hostKind: host === "native" ? "local-native" : "local-tmux",
    })!;
    const args = mode === "panel restore" ? restore.args : ["run", "agy", ws, "--name", label];

    const code = await main([process.execPath, "h2a", ...args, "--no-attach", "--no-h2a", "--no-gw",
      ...(mode === "background" ? ["--background"] : [])]);

    expect(code).toBe(0);
    expect(fake.start).toHaveBeenCalledOnce();
    const metadata = fake.start.mock.calls[0]?.[host === "native" ? 5 : 6];
    expect(metadata).toMatchObject({ sessionClass: "background" });
    if (mode === "background") expect(metadata).not.toHaveProperty("refreshDisplayEnv");
    else expect(metadata).toHaveProperty("refreshDisplayEnv", true);
  });

  it.each(["review", "challenge"])("hydrogenReviewPublishesFinalAnswerOnBothHosts (%s)", async role => {
    const model = "gemini-4-hydrogen-high";
    const finalAnswer = "  Vérifié 🧭\nSee sample.ts line 8.\n";
    const frames = [
      { event: "init", conversation_id: "sample" },
      { event: "step_update", step_update: { text_delta: "draft" } },
      { event: "result", result: { conversation_id: "sample", status: "SUCCESS", response: finalAnswer } },
    ].map(frame => JSON.stringify(frame)).join("\n");
    const provider = join(dir, "provider.mjs");
    writeFileSync(provider, `
      process.stdin.resume();
      process.stdin.on("end", () => {
        console.error("irrelevant diagnostic");
        process.stdout.write(${JSON.stringify(frames)});
      });
    `);
    // Exercise each host's real argv construction, intercepting the create operation.
    // Run only the compiled supervisor with a local Node fixture, never the host wrappers.
    const native = await vi.importActual<typeof import("./native-host.js")>("./native-host.js");
    fake.headless.mockImplementation(host === "native" ? native.startNativeHeadlessSession : readiness.startHeadlessSession);
    const { spawnSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const supervisor = fileURLToPath(new URL("../dist/agy-headless.js", import.meta.url));
    let providerArgs: string[] | undefined;
    fake.hostCommand.mockImplementation((command: string, argv: string[]) => {
      if (argv[0] === "new-session" || argv[1] === "create") {
        const index = argv.findIndex(arg => arg.endsWith("/agy-headless.js"));
        const cli = argv.indexOf("agy", index + 1);
        if (index < 0 || cli < 0) throw new Error("expected supervised agy launch");
        providerArgs = argv.slice(cli + 1);
        const child = spawnSync(process.execPath, [supervisor, ...argv.slice(index + 1, cli),
          process.execPath, provider, ...providerArgs], { cwd: ws, encoding: "utf8", timeout: 8_000 });
        if (child.status !== 0) throw new Error(child.stderr || "fixture supervisor failed");
        return { status: 0, stdout: host === "native" ? JSON.stringify({ pid: process.pid }) : "%1\n" };
      }
      if (command === "tmux") return { status: 0, stdout: "" };
      const payload = { verdict: "dead", admitted: true, launchFence: true, hostPid: process.pid,
        generation: "fixture", socketPath: join(dir, "fixture.sock") };
      return { status: 0, stdout: JSON.stringify(payload) };
    });
    const result = await launch(host, true, model, role);
    expect(result).toMatchObject({ kind: "h2a.run.completion", state: "done", model, exitCode: 0 });
    expect(providerArgs).toEqual(["--model", model, "--input-format", "stream-json", "--output-format", "stream-json"]);
    expect(statSync(result.result.path).mode & 0o777).toBe(0o600);
    for (const receipt of [result, JSON.parse(readFileSync(result.result.path, "utf8"))]) {
      if (role === "review") expect(receipt.finalAnswer).toBe(finalAnswer);
      else expect(receipt).not.toHaveProperty("finalAnswer");
    }
    expect(fake.sidecar).not.toHaveBeenCalled();
  });
  it("returns the interactive quota and persists its absolute reset", async () => {
    const result=await launch(host);
    expect(result.code).toBe("agy-claude-quota-exhausted");
    expect(result.resetsAt).toBeTypeOf("string");
    expect(JSON.parse(readFileSync(join(dir,"h2a/agy-claude-quota.json"),"utf8")).resetsAt).toBe(result.resetsAt);
    expect(fake.stop).toHaveBeenCalledTimes(1);
  });
  it("does not attribute a non-Claude AGY refusal to the Claude pool", async () => {
    fake.delivery.mockReturnValue({state:"provider-blocked",reason:"quota",capture:"❯",waitedMs:1,evidence:"composer-text",
      providerError:agyClaudeQuotaError("agy-claude:http-429",diagnostic)});
    const result=await launch(host,false,"gemini-4-argon");
    expect(result.state).toBe("provider-blocked");
    expect(result.code).toBeUndefined();
    expect(existsSync(join(dir,"h2a/agy-claude-quota.json"))).toBe(false);
  });
  it("keeps the real wrapped quota through delivery and a six-line capture tail", async () => {
    const quota='AGY_ERROR {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 156h32m24s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}';
    const footer="composer border\r\n❯\r\ncomposer bottom\r\nworkspace\r\nmodel\r\nstatus\r\nhelp";
    const screen=await renderTerminalScreen(`AGY Claude\r\n${quota}\r\n${footer}`);
    let clock=Date.now(), pasted="", submitted=false;
    fake.delivery.mockImplementation((_pane, prompt) => deliverInitialPrompt("fake-agy",prompt,{
      capturePane:()=>submitted?screen:`AGY Claude\n╭───────────────────────────╮\n│ > ${pasted || "Ready"} │\n╰───────────────────────────╯\n  ? for shortcuts`,
      clearComposer:()=>true, pasteBlock:(_pane,text)=>{pasted=text;return true;},
      submit:()=>{submitted=true;return true;}, cpuMs:()=>submitted?1000:0,
      now:()=>clock, sleep:ms=>{clock+=ms;},
    },{profile:"agy"}));
    const result=await launch(host);
    expect(result.code).toBe("agy-claude-quota-exhausted");
    expect(result.resetsAt).toBe(new Date(clock+(156*3600+32*60+24)*1000).toISOString());
    expect(result).toMatchObject({retrySafe:false,retryable:false,model:"claude-opus-5-5-high"});
    expect(JSON.parse(readFileSync(join(dir,"h2a/agy-claude-quota.json"),"utf8")).resetsAt).toBe(result.resetsAt);
    expect(fake.stop).toHaveBeenCalledTimes(1);
  });
  it("removes the previous result before handing off the new headless launch", async () => {
    const path=join(ws,".h2a/runs/agy-review/result.json");
    mkdirSync(join(ws,".h2a/runs/agy-review"),{recursive:true});
    writeFileSync(path,JSON.stringify({kind:"h2a.run.completion",state:"done"}));
    // Even a recent or future timestamp cannot identify the previous generation.
    fake.headless.mockImplementation(() => {
      expect(existsSync(path)).toBe(false);
      return {name:"h2a-agy-review",slug:"agy-review",agentPane:"%1"};
    });
    expect((await launch(host,true)).state).toBe("started");
  });
  it("returns a typed completion published during the post-launch PID probe", async () => {
    const completed={kind:"h2a.run.failure",version:1,state:"failed",code:"agy-claude-quota-exhausted",retrySafe:false,
      retryable:false,resetsAt:"2026-10-24T03:27:24Z",model:"claude-opus-5-5-high"};
    fake.pid.mockImplementation(() => {
      writeFileSync(join(ws,".h2a/runs/agy-review/result.json"),JSON.stringify(completed));
      return undefined;
    });
    const result=await launch(host,true);
    expect(result.code).toBe(completed.code);
    expect(result.resetsAt).toBe(completed.resetsAt);
    expect(fake.stop).not.toHaveBeenCalled();
  });
  it("accepts a new headless completion despite an older filesystem clock", async () => {
    const completed={kind:"h2a.run.failure",version:1,state:"failed",code:"agy-claude-quota-exhausted",retrySafe:false,
      retryable:false,resetsAt:"2026-10-24T03:27:24Z",model:"claude-opus-5-5-high"};
    fake.headless.mockImplementation(()=>{
      const path=join(ws,".h2a/runs/agy-review/result.json");
      writeFileSync(path,JSON.stringify(completed));
      utimesSync(path,new Date(0),new Date(0));
      return {name:"h2a-agy-review",slug:"agy-review",agentPane:"%1"};
    });
    const result=await launch(host,true);
    expect(result.code).toBe(completed.code);
    expect(result.resetsAt).toBe(completed.resetsAt);
    expect(process.exitCode).toBe(1);
    expect(fake.stop).not.toHaveBeenCalled();
  });
  it("preserves embedded effort in gemini-4-carbon-{high,low} and gemini-4-argon-high CLI launches", async () => {
    fake.delivery.mockReturnValue({state:"working",waitedMs:1,cpuDeltaMs:50});
    for (const [inputModel, expectedModel, expectedEffort] of [
      ["gemini-4-carbon-high", "gemini-4-carbon", "high"],
      ["gemini-4-carbon-low", "gemini-4-carbon", "low"],
      ["gemini-4-argon-high", "gemini-4-argon-high", "high"],
      ["gemini-4-argon-low", "gemini-4-argon-low", "low"],
      ["argon-high", "gemini-4-argon-high", "high"],
    ] as const) {
      fake.start.mockClear();
      stdout.mockClear();
      const result = await launch(host, false, inputModel);
      expect(result.ok).toBe(true);
      expect(result.session.model).toBe(expectedModel);
      expect(fake.start).toHaveBeenCalledTimes(1);
      expect(fake.start.mock.calls[0]?.[3]).toEqual(["--model", expectedModel, "--effort", expectedEffort]);
    }
  });
  it("refuses h2a run agy --model gemini-4-carbon --effort max on the CLI", async () => {
    vi.stubEnv("H2A_SESSION_HOST", host);
    await main([
      process.execPath, "h2a", "run", "agy", ws,
      "--name", "agy-review", "--model", "gemini-4-carbon", "--effort", "max",
      "--prompt-stdin", "--background", "--no-attach", "--no-h2a", "--no-gw", "--json",
    ]);
    expect(process.exitCode).toBe(2);
    expect(fake.start).not.toHaveBeenCalled();
    const out = JSON.parse(stdout.mock.calls.map(call => String(call[0])).join(""));
    expect(out.code).toBe("agy-effort-unsupported");
    expect(out.error).toMatch(/gemini-4-carbon.*low\|medium\|high.*max/i);
  });
  it.each(["xhigh", "max"])("keeps the Muse Ember alias receipt and argv canonical at %s effort", async effort => {
    vi.stubEnv("H2A_SESSION_HOST", host);
    fake.delivery.mockReturnValue({state:"working",waitedMs:1,cpuDeltaMs:50});
    await main([
      process.execPath, "h2a", "run", "muse", dir,
      "--name", "ember-review", "--model", "muse-ember", "--effort", effort,
      "--prompt-stdin", "--background", "--no-attach", "--no-h2a", "--no-gw", "--json",
    ]);
    const out = JSON.parse(stdout.mock.calls.map(call => String(call[0])).join(""));
    expect(out.ok).toBe(true);
    expect(out.session.model).toBe("muse-ember-1.0");
    expect(out.session.gateway).toBe("direct");
    expect(fake.start).toHaveBeenCalledTimes(1);
    expect(fake.start.mock.calls[0]?.[3]).toEqual(["--model", "muse-ember-1.0", "--reasoning-effort", effort]);
  });
  it("h2a run claude passes effort max to the native Claude --effort flag", async () => {
    vi.stubEnv("H2A_SESSION_HOST", host);
    fake.delivery.mockReturnValue({state:"working",waitedMs:1,cpuDeltaMs:50});
    await main([
      process.execPath, "h2a", "run", "claude", dir,
      "--name", "opus-design", "--model", "claude-opus-5-5", "--effort", "max",
      "--prompt-stdin", "--background", "--no-attach", "--no-h2a", "--no-gw", "--json",
    ]);
    const out = JSON.parse(stdout.mock.calls.map(call => String(call[0])).join(""));
    expect(out.ok).toBe(true);
    expect(fake.start).toHaveBeenCalledTimes(1);
    const argv = fake.start.mock.calls[0]?.[3] as string[];
    expect(argv.slice(argv.indexOf("--effort"), argv.indexOf("--effort") + 2)).toEqual(["--effort", "max"]);
  });
  it("normalizes session.model in the CLI JSON receipt for claude fable aliases", async () => {
    vi.stubEnv("H2A_SESSION_HOST", host);
    fake.delivery.mockReturnValue({state:"working",waitedMs:1,cpuDeltaMs:50});
    for (const alias of ["fable-5.2", "fable52"]) {
      fake.start.mockClear();
      stdout.mockClear();
      await main([
        process.execPath, "h2a", "run", "claude", dir,
        "--name", "fable-review", "--model", alias, "--effort", "high",
        "--prompt-stdin", "--background", "--no-attach", "--no-h2a", "--no-gw", "--json",
      ]);
      const out = JSON.parse(stdout.mock.calls.map(call => String(call[0])).join(""));
      expect(out.ok).toBe(true);
      expect(out.session.model).toBe("claude-fable-5-2");
      expect(fake.start).toHaveBeenCalledTimes(1);
      expect(fake.start.mock.calls[0]?.[3]).toEqual(["--model", "claude-fable-5-2", "--effort", "high"]);
    }
  });
});

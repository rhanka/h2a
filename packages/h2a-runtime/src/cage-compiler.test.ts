import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  CAGE_ENGINE_COMMANDS, CAGE_ENGINE_SHIM_MESSAGE, CAGE_NO_ENGINE_HOST, cageEngineEnvArgs,
  compileCageEngineSockets, writeCageEngineShims, type CageEngineSocketPlan,
} from "./cage-compiler.js";
import { builtinCagePolicy } from "./cage-policies.js";
import { CagePolicyError, type CagePolicyDocument } from "./cage-policy.js";
import { museOuterMounts } from "./muse-outer.js";

const BWRAP = "/usr/bin/bwrap";

// Admitted-TMPDIR scratch, like every other runtime suite.
function scratch(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `${prefix}-`)));
}

// Hosts that refuse a nested user namespace cannot run bwrap inside the test
// sandbox; the argv contract below still holds there. CI admits the nested jail.
function nestedBwrapAvailable(): boolean {
  const probe = spawnSync(BWRAP, ["--unshare-pid", "--die-with-parent", "--ro-bind", "/", "/", "--", "/bin/true"], {
    stdio: "ignore", timeout: 5_000,
  });
  return probe.status === 0;
}

function planFor(engineSockets?: CageEngineSocketPlan) {
  return museOuterMounts({
    workspace: "/w/ws", runDir: "/w/ws/.h2a/runs/r", privateState: "/w/state", masks: [], installRoots: [],
    ...(engineSockets ? { engineSockets } : {}),
  });
}

function listen(path: string): Promise<Server> {
  const server = createServer(socket => socket.end("open"));
  return new Promise(resolve => server.listen(path, () => resolve(server)));
}

function probe(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout.split("\n").find(line => line.startsWith("PROBE "))!.slice(6));
}

describe("cage compiler keeps the engine-socket floor", () => {
  it("refuses a policy that would expose an engine socket instead of masking it", () => {
    const open = builtinCagePolicy("open");
    const forged = {
      ...open, controls: { ...open.controls, engineSockets: "shared" },
    } as unknown as CagePolicyDocument;
    expect(() => compileCageEngineSockets(forged, { shimDir: "/w/bin" })).toThrow(CagePolicyError);
    expect(() => compileCageEngineSockets(forged, { shimDir: "/w/bin" })).toThrow(/engineSockets violates the floor/);
    expect(compileCageEngineSockets(open, { shimDir: "/w/bin" }).engineSockets).toBe("masked");
  });
});

describe("cage compiler turns the open policy into masks, environment and shims", () => {
  it("masks only what exists, hides a socket under a masked directory, and clears the engine environment", () => {
    const base = scratch(".tmp-cage-engine-plan");
    try {
      const run = join(base, "run");
      const kiri = join(run, "kiri");
      const docker = join(run, "docker");
      mkdirSync(kiri, { recursive: true });
      mkdirSync(docker);
      const dockerSocket = join(run, "docker.sock");
      const kiriSocket = join(kiri, "docker.container.sock");
      for (const path of [dockerSocket, kiriSocket]) writeFileSync(path, "");
      // /var/run is a symlink to /run on every host: same file, one mask.
      symlinkSync(run, join(base, "var-run"));
      const shimDir = join(base, "cage-bin");
      const built = compileCageEngineSockets(builtinCagePolicy("open"), {
        dirs: [kiri, docker, join(run, "containerd")],
        sockets: [dockerSocket, join(base, "var-run/docker.sock"), kiriSocket, join(run, "absent.sock")],
        shimDir,
      });
      expect(built.dirs).toEqual([kiri, docker]);
      expect(built.masks).toEqual([realpathSync(dockerSocket)]);
      expect(built.setEnv).toEqual({ DOCKER_HOST: CAGE_NO_ENGINE_HOST });
      expect(built.unsetEnv).toEqual(["DOCKER_CONTEXT"]);
      expect(built.shims.map(shim => shim.path)).toEqual(CAGE_ENGINE_COMMANDS.map(command => join(shimDir, command)));
      writeCageEngineShims(built);
      expect(cageEngineEnvArgs(built, "/usr/local/bin:/usr/bin:/bin")).toEqual([
        "--setenv", "PATH", `${shimDir}:/usr/local/bin:/usr/bin:/bin`,
        "--setenv", "DOCKER_HOST", CAGE_NO_ENGINE_HOST, "--unsetenv", "DOCKER_CONTEXT",
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("emits the masks after every other bind, in the shape the in-jail verifier checks", () => {
    const engineSockets: CageEngineSocketPlan = {
      engineSockets: "masked", dirs: ["/run/kiri"], masks: ["/run/docker.sock"],
      setEnv: { DOCKER_HOST: CAGE_NO_ENGINE_HOST }, unsetEnv: ["DOCKER_CONTEXT"], shims: [],
    };
    const { mounts, isolationBinds } = planFor(engineSockets);
    const at = (...tokens: string[]) => mounts.findIndex((_, index) =>
      tokens.every((token, offset) => mounts[index + offset] === token));
    expect(at("--tmpfs", "/run/kiri")).toBeGreaterThan(at("--bind", "/w/ws", "/w/ws"));
    expect(at("--remount-ro", "/run/kiri")).toBe(at("--tmpfs", "/run/kiri") + 2);
    expect(at("--ro-bind", "/dev/null", "/run/docker.sock")).toBe(mounts.length - 3);
    expect(isolationBinds).toEqual(expect.arrayContaining([
      { target: "/run/kiri", mode: "tmpfs" },
      { source: "/dev/null", target: "/run/docker.sock", mode: "ro" },
    ]));
    expect(cageEngineEnvArgs(engineSockets, "/usr/bin:/bin")).toEqual([
      "--setenv", "DOCKER_HOST", CAGE_NO_ENGINE_HOST, "--unsetenv", "DOCKER_CONTEXT",
    ]);
  });
});

describe("a lane cage stops reaching the container engines (#829 A3)", () => {
  it("refuses an in-cage connect() to the Docker and Kiri sockets that the cage reached before", async () => {
    if (!nestedBwrapAvailable()) {
      console.warn("[cage-compiler.test] nested bwrap unavailable: in-cage leg not exercised on this host");
      return;
    }
    const base = scratch(".tmp-cage-engine-jail");
    const servers: Server[] = [];
    try {
      const run = join(base, "run");
      const kiri = join(run, "kiri");
      mkdirSync(kiri, { recursive: true });
      const dockerSocket = join(run, "docker.sock");
      const kiriSocket = join(kiri, "docker.sock");
      servers.push(await listen(dockerSocket), await listen(kiriSocket));
      const workspace = join(base, "ws");
      const runDir = join(workspace, ".h2a/runs/r");
      const privateState = join(workspace, "state");
      for (const path of [runDir, privateState]) mkdirSync(path, { recursive: true });
      const layout = { workspace, runDir, privateState, masks: [], installRoots: [] };
      const built = compileCageEngineSockets(builtinCagePolicy("open"), {
        dirs: [kiri], sockets: [dockerSocket], shimDir: join(base, "cage-bin"),
      });
      writeCageEngineShims(built);
      const before = museOuterMounts(layout);
      const after = museOuterMounts({ ...layout, engineSockets: built });
      const child = join(workspace, "probe.mjs");
      writeFileSync(child, `
import net from "node:net";
import { spawnSync } from "node:child_process";
const connect = path => new Promise(resolve => {
  const socket = net.createConnection(path);
  socket.once("connect", () => { socket.end(); resolve("connected"); });
  socket.once("error", error => resolve(error.code));
});
const shim = spawnSync("docker", [], { encoding: "utf8" });
console.log("PROBE " + JSON.stringify({
  docker: await connect(process.argv[2]), kiri: await connect(process.argv[3]),
  shimStatus: shim.status, shimStderr: shim.stderr.trim(),
}));
`);
      const launch = (mounts: string[], path: string) => spawnSync(BWRAP, [
        "--unshare-pid", "--new-session", "--die-with-parent", ...mounts, "--chdir", workspace,
        "--setenv", "PATH", path, "--", process.execPath, child, dockerSocket, kiriSocket,
      ], { cwd: workspace, encoding: "utf8", timeout: 20_000 });
      // Today's cage: a read-only root bind does not stop connect().
      const reachable = launch(before.mounts, "/usr/local/bin:/usr/bin:/bin");
      expect(reachable.status).toBe(0);
      expect(probe(reachable.stdout)).toMatchObject({ docker: "connected", kiri: "connected" });
      // The compiled open policy: both engines refused, and the shim says why.
      const refused = launch(after.mounts, `${join(base, "cage-bin")}:/usr/local/bin:/usr/bin:/bin`);
      expect(refused.status).toBe(0);
      expect(refused.stderr).toBe("");
      expect(probe(refused.stdout)).toEqual({
        docker: "ECONNREFUSED", kiri: "ENOENT", shimStatus: 126, shimStderr: CAGE_ENGINE_SHIM_MESSAGE,
      });
    } finally {
      for (const server of servers) server.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

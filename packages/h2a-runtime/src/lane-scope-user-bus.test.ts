import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectTransientScope, type LaneScopeDeps } from "./lane-scope.js";
import { LANE_SCOPE_SLICE, launchLaneInScope } from "./lane-scope-adapter.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCRATCH = join(process.env.H2A_TEST_STATE_ROOT?.trim() || join(REPO_ROOT, ".tmp"), "lane-scope-user-bus");
const UNIT = "h2a-run-r8-i1.scope";
const CENTRAL = "/user.slice/user-1000.slice/user@1000.service/h2a-mcp-central.scope";
const SCOPE_CG = `/user.slice/user-1000.slice/user@1000.service/${LANE_SCOPE_SLICE}/${UNIT}`;
const BUS_ERROR = "Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined";
const LIMITS: Record<string, string> = {
  "memory.high": "1610612736", "memory.max": "2147483648", "memory.swap.max": "0", "pids.max": "256", "cgroup.events": "populated 1\n",
};

let root: string;
let bin: string;
let runtimeDir: string;
const savedEnv = { PATH: process.env.PATH, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };

beforeEach(() => {
  mkdirSync(SCRATCH, { recursive: true });
  root = realpathSync(mkdtempSync(join(SCRATCH, "case-")));
  bin = join(root, "bin");
  runtimeDir = join(root, "runtime");
  mkdirSync(bin);
  mkdirSync(runtimeDir, { mode: 0o700 });
});
afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

/** The lane PATH holds only this directory, so the real systemd tools are unreachable. */
function fakeTool(name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\nprintf '%s' "\${XDG_RUNTIME_DIR-absent}" > '${root}/${name}.xdg'\n${body}\n`);
  chmodSync(path, 0o755);
}
const seenRuntimeDir = (name: string): string => readFileSync(join(root, `${name}.xdg`), "utf8");

function launch(env: NodeJS.ProcessEnv = {}, deps: LaneScopeDeps = {}) {
  return launchLaneInScope({
    runId: "r8", incarnation: "i1", command: "/fixture/lane", args: [], cwd: root, centralCgroup: CENTRAL,
    env: { HOME: root, PATH: bin, ...env },
  }, {
    platform: "linux", runtimeDir, verifyTimeoutMs: 5_000,
    readProcCgroup: () => "0::/not/the/scope\n",
    runSystemctl: () => { throw new Error("no scope to inspect"); },
    ...deps,
  });
}
const reasonOf = (result: Awaited<ReturnType<typeof launch>>): string => {
  if (result.ok) throw new Error("expected a refusal");
  expect(result.code).toBe("lane-isolation-unavailable");
  return result.reason;
};

describe("lane scope started by a CLI that provides only HOME and PATH", () => {
  const refuse = `echo '${BUS_ERROR}' >&2; exit 1`;

  it("gives systemd-run the owned user runtime directory", async () => {
    fakeTool("systemd-run", refuse);
    await launch();
    expect(seenRuntimeDir("systemd-run")).toBe(runtimeDir);
    await launch({ XDG_RUNTIME_DIR: "" });
    expect(seenRuntimeDir("systemd-run")).toBe(runtimeDir);
  });

  it("keeps a runtime directory chosen by the caller", async () => {
    fakeTool("systemd-run", refuse);
    await launch({ XDG_RUNTIME_DIR: "/chosen/by/caller" });
    expect(seenRuntimeDir("systemd-run")).toBe("/chosen/by/caller");
  });

  it("ignores a runtime directory that is missing, not a directory, a symlink, or owned by another uid", async () => {
    fakeTool("systemd-run", refuse);
    const file = join(root, "file");
    const link = join(root, "link");
    writeFileSync(file, "");
    symlinkSync(runtimeDir, link);
    for (const deps of [
      { runtimeDir: join(root, "missing") }, { runtimeDir: file }, { runtimeDir: link }, { uid: process.getuid!() + 1 },
    ]) {
      const reason = reasonOf(await launch({}, deps));
      expect(seenRuntimeDir("systemd-run")).toBe("absent");
      expect(reason).toContain(BUS_ERROR);
    }
  });

  it("gives systemctl the same directory, so placement can be verified", () => {
    fakeTool("systemctl", "echo ActiveState=active");
    process.env.PATH = bin;
    delete process.env.XDG_RUNTIME_DIR;
    expect(inspectTransientScope(UNIT, { runtimeDir })).toMatchObject({ ok: true, activeState: "active" });
    expect(seenRuntimeDir("systemctl")).toBe(runtimeDir);
  });
});

describe("systemd-run stderr in the refusal", () => {
  it("reports why the launcher exited", async () => {
    fakeTool("systemd-run", `echo '${BUS_ERROR}' >&2; exit 1`);
    expect(reasonOf(await launch())).toBe(
      `scope launcher exited before placement was verified; systemd-run stderr: ${BUS_ERROR}`,
    );
  });

  it("adds nothing when the launcher printed nothing", async () => {
    fakeTool("systemd-run", "exit 1");
    expect(reasonOf(await launch())).toBe("scope launcher exited before placement was verified");
  });

  it("is one bounded line", async () => {
    fakeTool("systemd-run", "i=0; while [ $i -lt 3000 ]; do echo 'long line' >&2; i=$((i+1)); done; exit 1");
    const reason = reasonOf(await launch());
    expect(reason).toMatch(/long line long line .*…$/);
    expect(reason).not.toMatch(/[\x00-\x1f]/);
    expect(reason.length).toBeLessThan(500);
  });

  it("carries no credential from the environment or in a credential shape", async () => {
    fakeTool("systemd-run", [
      `echo "env $LANE_API_KEY" >&2`, "echo 'password=hunter2 url https://bob:pw9@host/x' >&2",
      "echo 'Bearer abc.def sk-abcdefgh12345' >&2", "echo 'last words' >&2", "exit 1",
    ].join("\n"));
    const reason = reasonOf(await launch({ LANE_API_KEY: "short-value" }));
    expect(reason).toContain("last words");
    for (const secret of ["short-value", "hunter2", "pw9", "abc.def", "sk-abcdefgh12345"]) expect(reason).not.toContain(secret);
  });

  it("still refuses a launcher that stays alive outside its scope", async () => {
    fakeTool("systemd-run", "echo 'started anyway' >&2; read -r line; echo released > released");
    const reason = reasonOf(await launch({}, { verifyTimeoutMs: 300 }));
    expect(reason).toContain(`outside ${LANE_SCOPE_SLICE}/${UNIT}`);
    expect(() => readFileSync(join(root, "released"))).toThrow();
  });

  it("leaves the stderr of a verified lane to the caller", async () => {
    fakeTool("systemd-run", "echo 'before release' >&2; read -r line; echo \"after $line\" >&2");
    const result = await launch({}, {
      readProcCgroup: () => `0::${SCOPE_CG}\n`,
      readCgroupFile: (path) => LIMITS[path.slice(path.lastIndexOf("/") + 1)]!,
      runSystemctl: () => ({
        status: 0, stderr: "",
        stdout: `ActiveState=active\nControlGroup=${SCOPE_CG}\nInvocationID=inv-r8\nRuntimeMaxUSec=10800000000`,
      }),
    });
    if (!result.ok) throw new Error(result.reason);
    let stderr = "";
    result.child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    await new Promise((done) => result.child.once("close", done));
    expect(stderr).toBe("before release\nafter GO\n");
  });
});

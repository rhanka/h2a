import { spawnSync } from "node:child_process";
import {
  mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  maskedDirectories, MUSE_OUTER_CONTROL, museOuterMounts, ownInstallRoots, systemBusArgs, systemBusMasks,
} from "./muse-outer.js";

const BWRAP = "/usr/bin/bwrap";
const SOURCE = fileURLToPath(new URL("./muse-outer.ts", import.meta.url));

// Admitted-TMPDIR scratch, like every other runtime suite.
function scratch(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `${prefix}-`)));
}

/**
 * Lay out h2a like `npm install --global @sentropic/h2a` does under a
 * throwaway HOME whose npm prefix is ~/.npm-global: the runtime is the nested
 * `@sentropic/h2a/node_modules/@sentropic/h2a-runtime`, i.e. inside the
 * `@sentropic` scope that the outer isolation masks.
 */
function installGlobally(base: string) {
  const home = join(base, "home");
  const scope = join(home, ".npm-global/lib/node_modules/@sentropic");
  const runtime = join(scope, "h2a/node_modules/@sentropic/h2a-runtime");
  mkdirSync(join(runtime, "dist"), { recursive: true });
  writeFileSync(join(scope, "h2a/package.json"), JSON.stringify({ name: "@sentropic/h2a", type: "module" }));
  writeFileSync(join(runtime, "package.json"), JSON.stringify({ name: "@sentropic/h2a-runtime", type: "module" }));
  const guard = join(runtime, "dist/muse-outer.js");
  writeFileSync(guard, ts.transpileModule(readFileSync(SOURCE, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText);
  writeFileSync(join(runtime, "dist/scoped-temp.mjs"),
    readFileSync(new URL("./scoped-temp.mjs", import.meta.url)));
  mkdirSync(join(scope, "other"), { recursive: true });
  writeFileSync(join(scope, "other/secret.txt"), "scope secret");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh/id_test"), "ssh secret");
  return { home, scope, runtime, guard };
}

function planFor(base: string, home: string, guard: string, systemBusPaths: string[] = []) {
  const workspace = join(base, "ws");
  const runDir = join(workspace, ".h2a/runs/muse-own-install");
  const privateState = join(runDir, "muse-outer-state");
  mkdirSync(privateState, { recursive: true });
  const masks = maskedDirectories(home, {});
  const plan = museOuterMounts({
    workspace, runDir, privateState, masks, installRoots: ownInstallRoots(guard), dockerSocket: false,
    systemBusPaths,
  });
  return { workspace, masks, ...plan };
}

function nestedBwrapAvailable(): boolean {
  const probe = spawnSync(BWRAP, ["--unshare-pid", "--die-with-parent", "--ro-bind", "/", "/", "--", "/bin/true"], {
    stdio: "ignore", timeout: 5_000,
  });
  return probe.status === 0;
}

describe("muse outer isolation keeps h2a's own install reachable", () => {
  it("resolves the running install root, including a nested npm-global h2a-runtime", () => {
    expect(ownInstallRoots()).toEqual([realpathSync(fileURLToPath(new URL("..", import.meta.url)))]);
    const base = scratch(".tmp-muse-own-root");
    try {
      const { runtime, guard } = installGlobally(base);
      expect(ownInstallRoots(guard)).toEqual([runtime]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("re-binds the masked install read-only between the mask tmpfs and its read-only remount", () => {
    const base = scratch(".tmp-muse-own-plan");
    try {
      const { home, scope, runtime, guard } = installGlobally(base);
      const { masks, mounts, isolationBinds } = planFor(base, home, guard);
      const ssh = join(home, ".ssh");
      expect(masks).toEqual(expect.arrayContaining([scope, ssh]));
      const at = (...tokens: string[]) => mounts.findIndex((_, index) =>
        tokens.every((token, offset) => mounts[index + offset] === token));
      // bwrap applies mounts in argv order: tmpfs, then the install, then ro.
      const tmpfs = at("--tmpfs", scope);
      const rebind = at("--ro-bind", runtime, runtime);
      const remount = at("--remount-ro", scope);
      expect(tmpfs).toBeGreaterThanOrEqual(0);
      expect(rebind).toBeGreaterThan(tmpfs);
      expect(remount).toBeGreaterThan(rebind);
      // Only the running package root comes back; never as a writable bind.
      expect(mounts.filter(token => token.startsWith(scope))).toEqual([scope, runtime, runtime, scope]);
      expect(at("--bind", runtime)).toBe(-1);
      expect(at("--tmpfs", ssh)).toBeGreaterThanOrEqual(0);
      expect(at("--remount-ro", ssh)).toBe(at("--tmpfs", ssh) + 2);
      // The in-jail guard checks every one of these binds.
      expect(isolationBinds).toEqual(expect.arrayContaining([
        { target: scope, mode: "tmpfs" },
        { source: runtime, target: runtime, mode: "ro" },
        { target: ssh, mode: "tmpfs" },
      ]));
      expect(isolationBinds.filter(bind => bind.target.startsWith(scope))).toHaveLength(2);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("runs the masked install's guard inside bwrap while the other masks still hide their content", () => {
    // Hosts that refuse a nested user namespace (Ubuntu's stock bwrap AppArmor
    // profile inside the test sandbox) cannot run bwrap here; the argv contract
    // above still holds there. CI's barrier profile admits the nested jail.
    if (!nestedBwrapAvailable()) {
      console.warn("[muse-outer.test] nested bwrap unavailable: end-to-end leg not exercised on this host");
      return;
    }
    const base = scratch(".tmp-muse-own-e2e");
    try {
      const { home, scope, runtime, guard } = installGlobally(base);
      const systemBus = join(base, "ws/system_bus_socket");
      const { workspace, mounts, isolationBinds } = planFor(base, home, guard, [systemBus]);
      writeFileSync(systemBus, "system bus secret");
      const fakeMuse = join(workspace, "fake-muse.mjs");
      writeFileSync(fakeMuse, `
import fs from "node:fs";
if (process.argv.includes("--version")) { console.log("fake-muse 0.0.0"); process.exit(0); }
const read = path => { try { fs.readFileSync(path); return "visible"; } catch (error) { return error.code; } };
const content = path => { try { return fs.readFileSync(path, "utf8"); } catch (error) { return error.code; } };
const write = path => { try { fs.writeFileSync(path, "x"); return "written"; } catch (error) { return error.code; } };
console.log("PROBE " + JSON.stringify({
  ssh: read(${JSON.stringify(join(home, ".ssh/id_test"))}),
  scopeSibling: read(${JSON.stringify(join(scope, "other/secret.txt"))}),
  outerPackage: read(${JSON.stringify(join(scope, "h2a/package.json"))}),
  guard: read(${JSON.stringify(guard)}),
  systemBus: content(${JSON.stringify(systemBus)}),
  installWrite: write(${JSON.stringify(join(runtime, "dist/planted.js"))}),
  homeWrite: write(${JSON.stringify(join(home, "planted"))}),
  workspaceWrite: write(${JSON.stringify(join(workspace, "planted"))}),
}));
`);
      const run = spawnSync(BWRAP, [
        "--unshare-pid", "--new-session", "--die-with-parent", ...mounts, "--chdir", workspace,
        "--", process.execPath, guard, readlinkSync("/proc/self/ns/pid"), home,
        JSON.stringify(isolationBinds), process.execPath, fakeMuse,
      ], { cwd: workspace, env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", timeout: 20_000 });
      expect(run.stderr).not.toContain("Cannot find module");
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.stdout).toContain(`${MUSE_OUTER_CONTROL} {"state":"verified"`);
      const probe = JSON.parse(run.stdout.split("\n").find(line => line.startsWith("PROBE "))!.slice(6));
      expect(probe).toEqual({
        ssh: "ENOENT", scopeSibling: "ENOENT", outerPackage: "ENOENT", guard: "visible", systemBus: "",
        installWrite: "EROFS", homeWrite: "EROFS", workspaceWrite: "written",
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("muse outer isolation removes the system bus and systemd's system manager", () => {
  it("masks every system-bus socket that exists, once per mount point, and nothing that is absent", () => {
    const base = scratch(".tmp-muse-system-bus");
    try {
      const socket = join(base, "run/dbus/system_bus_socket");
      const manager = join(base, "run/systemd/private");
      for (const path of [socket, manager]) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "");
      }
      // /var/run is a symlink to /run on every host: same inode, one mount point.
      symlinkSync(join(base, "run"), join(base, "var-run"));
      expect(systemBusMasks({}, [
        socket, join(base, "var-run/dbus/system_bus_socket"), manager,
        join(base, "run/systemd/io.systemd.Home"), join(base, "run/dbus/absent"),
      ])).toEqual([realpathSync(socket), realpathSync(manager)]);
      expect(systemBusMasks({}, [join(base, "run/dbus/absent")])).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("never masks the user bus under XDG_RUNTIME_DIR", () => {
    const base = scratch(".tmp-muse-user-bus");
    try {
      const runtime = join(base, "runtime");
      mkdirSync(runtime);
      const userBus = join(runtime, "bus");
      const manager = join(base, "io.systemd.Home");
      for (const path of [userBus, manager]) writeFileSync(path, "");
      const env = { XDG_RUNTIME_DIR: runtime };
      expect(systemBusMasks(env, [userBus])).toEqual([]);
      expect(systemBusMasks(env, [userBus, manager])).toEqual([realpathSync(manager)]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("points DBUS_SYSTEM_BUS_ADDRESS at an unusable address and records each mask as a /dev/null bind", () => {
    expect(systemBusArgs()).toEqual(["--setenv", "DBUS_SYSTEM_BUS_ADDRESS", "unix:path=/dev/null"]);
    // prepareMuseOuter refuses a /tmp workspace, so its argv cannot be built here:
    // pin the wiring that puts this block in the bwrap argv.
    expect(readFileSync(SOURCE, "utf8")).toContain("...systemBusArgs(),");
    const base = scratch(".tmp-muse-system-bus-plan");
    try {
      const workspace = join(base, "ws");
      const runDir = join(workspace, ".h2a/runs/muse-system-bus");
      const privateState = join(runDir, "muse-outer-state");
      mkdirSync(privateState, { recursive: true });
      const bus = join(base, "system_bus_socket");
      writeFileSync(bus, "");
      const options = { workspace, runDir, privateState, masks: [], installRoots: [], dockerSocket: false };
      const plan = museOuterMounts({ ...options, systemBusPaths: [bus] });
      expect(plan.isolationBinds).toContainEqual({ source: "/dev/null", target: bus, mode: "ro" });
      // bwrap applies mounts in argv order: the mask must land after the workspace bind.
      const maskAt = plan.mounts.findIndex((token, index) =>
        token === "--ro-bind" && plan.mounts[index + 1] === "/dev/null" && plan.mounts[index + 2] === bus);
      expect(maskAt).toBeGreaterThan(plan.mounts.indexOf(workspace));
      expect(plan.mounts.some((token, index) => token === "--tmpfs" && plan.mounts[index + 1] === bus)).toBe(false);
      // A host without any system-bus socket gets no bind at all.
      expect(museOuterMounts(options).isolationBinds.some(bind => bind.source === "/dev/null")).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

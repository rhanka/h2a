import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  maskedDirectories, MUSE_OUTER_CONTROL, museOuterMounts, ownInstallRoots,
  playwrightBrowsersDir, prepareMuseOuter, resolveGitBindDirs, runtimeSocketDir, systemBusArgs,
  systemBusDirectories, systemBusMasks, userBusArgs, userBusPaths,
} from "./muse-outer.js";

const BWRAP = "/usr/bin/bwrap";
const SOURCE = fileURLToPath(new URL("./muse-outer.ts", import.meta.url));
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// Admitted-TMPDIR scratch, like every other runtime suite.
function scratch(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `${prefix}-`)));
}

// Fixtures exercised against the protected-root guard must live outside
// every protected root: the admitted TMPDIR is the per-worker root under
// /run/h2a-test/r in the confined sandbox (and under /tmp on a plain
// host), so a Git dir or Playwright cache built there is rightly refused
// before the property under test. Build those fixtures under the
// repo-local .tmp view instead, like the Git-env fixture below; the
// assertions that consume them are unchanged.
function repoScratch(prefix: string): string {
  const root = join(REPO_ROOT, ".tmp", "muse-outer-guards");
  mkdirSync(root, { recursive: true });
  return realpathSync(mkdtempSync(join(root, `${prefix}-`)));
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

function planFor(base: string, home: string, guard: string, options: {
  systemBusPaths?: string[]; systemBusDirs?: string[]; exposedPaths?: string[]; userBusPaths?: string[];
  env?: NodeJS.ProcessEnv; longRuntime?: boolean;
} = {}) {
  const workspace = join(base, "ws");
  const runDir = join(workspace, ".h2a/runs/muse-own-install");
  const privateState = join(runDir, "muse-outer-state");
  const runtimeDir = join(privateState, options.longRuntime ? `runtime-${"a".repeat(90)}` : "runtime");
  mkdirSync(join(runtimeDir, "systemd"), { recursive: true });
  chmodSync(runtimeDir, 0o700);
  const masks = maskedDirectories(home, options.env ?? {});
  const plan = museOuterMounts({
    workspace, runDir, privateState, masks, installRoots: ownInstallRoots(guard),
    systemBusPaths: options.systemBusPaths ?? [],
    systemBusDirs: options.systemBusDirs ?? [],
    exposedPaths: options.exposedPaths ?? [],
    userBusPaths: options.userBusPaths ?? [],
    runtimeDir,
  });
  return { workspace, runtimeDir, masks, ...plan };
}

function nestedBwrapAvailable(): boolean {
  const probe = spawnSync(BWRAP, ["--unshare-pid", "--die-with-parent", "--ro-bind", "/", "/", "--", "/bin/true"], {
    stdio: "ignore", timeout: 5_000,
  });
  return probe.status === 0;
}

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (existsSync(path)) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${path}`);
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

  it("runs the masked install's guard inside bwrap while the other masks still hide their content", async () => {
    // Hosts that refuse a nested user namespace (Ubuntu's stock bwrap AppArmor
    // profile inside the test sandbox) cannot run bwrap here; the argv contract
    // above still holds there. CI's barrier profile admits the nested jail.
    if (!nestedBwrapAvailable()) {
      console.warn("[muse-outer.test] nested bwrap unavailable: end-to-end leg not exercised on this host");
      return;
    }
    const base = scratch(".tmp-muse-own-e2e");
    const systemBusServer = createServer(socket => socket.end());
    try {
      const { home, scope, runtime, guard } = installGlobally(base);
      const systemBus = join(base, "ws/system_bus_socket");
      const { workspace, mounts, isolationBinds } = planFor(base, home, guard, { systemBusPaths: [systemBus] });
      await new Promise<void>(resolve => systemBusServer.listen(systemBus, resolve));
      const fakeMuse = join(workspace, "fake-muse.mjs");
      writeFileSync(fakeMuse, `
import fs from "node:fs";
import net from "node:net";
if (process.argv.includes("--version")) { console.log("fake-muse 0.0.0"); process.exit(0); }
const read = path => { try { fs.readFileSync(path); return "visible"; } catch (error) { return error.code; } };
const connect = path => new Promise(resolve => { const socket = net.createConnection(path); socket.once("connect", () => { socket.end(); resolve("connected"); }); socket.once("error", error => resolve(error.code)); });
const write = path => { try { fs.writeFileSync(path, "x"); return "written"; } catch (error) { return error.code; } };
console.log("PROBE " + JSON.stringify({
  ssh: read(${JSON.stringify(join(home, ".ssh/id_test"))}),
  scopeSibling: read(${JSON.stringify(join(scope, "other/secret.txt"))}),
  outerPackage: read(${JSON.stringify(join(scope, "h2a/package.json"))}),
  guard: read(${JSON.stringify(guard)}),
  systemBus: await connect(${JSON.stringify(systemBus)}),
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
        ssh: "ENOENT", scopeSibling: "ENOENT", outerPackage: "ENOENT", guard: "visible", systemBus: "ECONNREFUSED",
        installWrite: "EROFS", homeWrite: "EROFS", workspaceWrite: "written",
      });
    } finally {
      systemBusServer.close();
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
      const options = { workspace, runDir, privateState, masks: [], installRoots: [] };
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

  it("preserves the session-bus address for the user bus and never for the system bus", () => {
    const base = scratch(".tmp-muse-user-bus-args");
    try {
      const runtime = join(base, "runtime");
      const bus = join(runtime, "bus");
      const manager = join(runtime, "systemd/private");
      const varlink = join(runtime, "systemd/io.systemd.Manager");
      mkdirSync(dirname(manager), { recursive: true });
      for (const path of [bus, manager, varlink]) writeFileSync(path, "");
      expect(userBusPaths({}, [bus, manager, varlink, join(runtime, "absent")]))
        .toEqual([bus, manager, varlink].map(path => realpathSync(path)).sort());
      const configured = `unix:path=${bus},guid=user-bus-test`;
      expect(userBusArgs({ DBUS_SESSION_BUS_ADDRESS: configured }, [bus]))
        .toEqual(["--setenv", "DBUS_SESSION_BUS_ADDRESS", configured]);
      expect(userBusArgs({}, [bus]))
        .toEqual(["--setenv", "DBUS_SESSION_BUS_ADDRESS", `unix:path=${bus}`]);
      expect(userBusArgs({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/dbus/system_bus_socket" }, [bus]))
        .toEqual(["--setenv", "DBUS_SESSION_BUS_ADDRESS", `unix:path=${bus}`]);
      expect(userBusArgs({ DBUS_SESSION_BUS_ADDRESS: "unix:abstract=session-bus-test" }, []))
        .toEqual(["--setenv", "DBUS_SESSION_BUS_ADDRESS", "unix:abstract=session-bus-test"]);
      expect(userBusArgs({}, [])).toEqual(["--unsetenv", "DBUS_SESSION_BUS_ADDRESS"]);
      const source = readFileSync(SOURCE, "utf8");
      expect(source).toContain("...userBusArgs(env),");
      expect(source).not.toContain('"--unsetenv", "SSH_AUTH_SOCK", "--unsetenv", "DBUS_SESSION_BUS_ADDRESS"');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("addresses a private runtime past the sun_path limit through a descriptor alias", async () => {
    // Linux AF_UNIX addresses stop at 107 bytes; the limit applies to the
    // longest socket name the runtime directory carries, counted in UTF-8 bytes.
    const longest = "/systemd/io.systemd.Manager";
    const atLimit = `/${"a".repeat(106 - longest.length)}`;
    expect(Buffer.byteLength(atLimit + longest)).toBe(107);
    expect(runtimeSocketDir(atLimit).path).toBe(atLimit);
    expect(runtimeSocketDir("/run/user/1000").path).toBe("/run/user/1000");
    expect(runtimeSocketDir(undefined).path).toBe("");
    const multibyte = `/${"é".repeat(40)}`;
    expect(multibyte.length + longest.length).toBeLessThanOrEqual(107);
    expect(Buffer.byteLength(multibyte + longest)).toBe(108);
    expect(() => runtimeSocketDir(multibyte)).toThrow(/no safe Unix socket address fits/);
    const base = scratch(".tmp-muse-runtime-alias");
    let server: ReturnType<typeof createServer> | undefined;
    try {
      const runtime = join(base, "é".repeat(40), "runtime");
      mkdirSync(runtime, { recursive: true });
      chmodSync(runtime, 0o700);
      expect(Buffer.byteLength(runtime + longest)).toBeGreaterThan(107);
      const alias = runtimeSocketDir(runtime);
      const aliasPath = alias.path;
      try {
        expect(aliasPath).toMatch(new RegExp(`^/proc/${process.pid}/fd/\\d+$`));
        expect(Buffer.byteLength(aliasPath + longest)).toBeLessThanOrEqual(107);
        // The alias is only an address: the canonical directory keeps the identity.
        expect(realpathSync(aliasPath)).toBe(realpathSync(runtime));
        server = createServer(socket => socket.end("user-bus"));
        await new Promise<void>(resolve => server!.listen(join(aliasPath, "bus"), resolve));
        expect(existsSync(join(runtime, "bus"))).toBe(true);
        const greeting = await new Promise<string>((resolve, reject) => {
          const socket = createConnection(join(aliasPath, "bus"));
          let data = "";
          socket.on("data", chunk => data += chunk);
          socket.once("end", () => resolve(data));
          socket.once("error", reject);
        });
        expect(greeting).toBe("user-bus");
      } finally {
        alias.dispose();
      }
      expect(() => realpathSync(aliasPath)).toThrow();
      chmodSync(runtime, 0o755);
      expect(() => runtimeSocketDir(runtime)).toThrow(/no safe Unix socket address fits/);
      chmodSync(runtime, 0o700);
      const link = join(base, "l".repeat(90));
      symlinkSync(runtime, link);
      expect(() => runtimeSocketDir(link)).toThrow(/no safe Unix socket address fits/);
    } finally {
      server?.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("isolates system-bus directories durably and binds preserved sockets before each mask turns read-only", () => {
    const base = scratch(".tmp-muse-bus-dirs-plan");
    try {
      const dbusDir = join(base, "run/dbus");
      const systemdDir = join(base, "run/systemd");
      for (const dir of [dbusDir, systemdDir]) mkdirSync(dir, { recursive: true });
      symlinkSync(join(base, "run"), join(base, "var-run"));
      expect(systemBusDirectories([dbusDir, join(base, "var-run/dbus"), systemdDir, join(base, "run/absent")]))
        .toEqual([realpathSync(dbusDir), realpathSync(systemdDir)]);
      expect(systemBusDirectories(["/run/user"])).toEqual([]);
      expect(readFileSync(SOURCE, "utf8")).toContain("systemBusDirs: systemBusDirectories(),");
      expect(readFileSync(SOURCE, "utf8")).toContain("userBusPaths: userBus, runtimeDir: runtime,");

      const runtime = join(base, "ru");
      const userBus = join(runtime, "bus");
      const userManager = join(runtime, "systemd/private");
      const systemSocket = join(systemdDir, "private");
      mkdirSync(dirname(userManager), { recursive: true });
      for (const path of [userBus, userManager, systemSocket]) writeFileSync(path, "");
      const workspace = join(base, "ws");
      const runDir = join(workspace, ".h2a/runs/muse-bus-plan");
      const privateState = join(runDir, "muse-outer-state");
      const runtimeDir = join(privateState, "runtime");
      mkdirSync(join(runtimeDir, "systemd"), { recursive: true });
      const plan = museOuterMounts({
        workspace, runDir, privateState, masks: [runtime], installRoots: [],
        systemBusPaths: [systemSocket], systemBusDirs: [systemdDir], userBusPaths: [userBus, userManager], runtimeDir,
      });
      const at = (...tokens: string[]) => plan.mounts.findIndex((_, index) =>
        tokens.every((token, offset) => plan.mounts[index + offset] === token));
      expect(at("--tmpfs", runtime)).toBeGreaterThanOrEqual(0);
      expect(at("--ro-bind", userBus, userBus)).toBeGreaterThan(at("--tmpfs", runtime));
      expect(at("--ro-bind", userManager, userManager)).toBeLessThan(at("--remount-ro", runtime));
      expect(at("--tmpfs", systemdDir)).toBeGreaterThanOrEqual(0);
      expect(at("--ro-bind", "/dev/null", systemSocket)).toBeGreaterThan(at("--tmpfs", systemdDir));
      expect(at("--ro-bind", "/dev/null", systemSocket)).toBeLessThan(at("--remount-ro", systemdDir));
      expect(plan.mounts.filter((token, index) =>
        token === "--ro-bind" && plan.mounts[index + 1] === "/dev/null" && plan.mounts[index + 2] === systemSocket))
        .toHaveLength(1);
      expect(plan.isolationBinds.filter(bind => bind.target === systemSocket))
        .toEqual([{ source: "/dev/null", target: systemSocket, mode: "ro" }]);
      expect(plan.isolationBinds).toEqual(expect.arrayContaining([
        { target: systemdDir, mode: "tmpfs" },
        { source: userBus, target: userBus, mode: "ro" },
        { source: userManager, target: userManager, mode: "ro" },
        { source: userBus, target: join(runtimeDir, "bus"), mode: "ro" },
        { source: userManager, target: join(runtimeDir, "systemd/private"), mode: "ro" },
      ]));
      expect(at("--ro-bind", userBus, join(runtimeDir, "bus"))).toBeGreaterThan(plan.mounts.indexOf(privateState));
      expect(at("--ro-bind", userManager, join(runtimeDir, "systemd/private"))).toBeGreaterThan(plan.mounts.indexOf(privateState));
      expect(readFileSync(SOURCE, "utf8")).not.toContain("system-bus-mask");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps the user bus functional inside bwrap while a system socket created after start stays hidden", async () => {
    if (!nestedBwrapAvailable()) {
      console.warn("[muse-outer.test] nested bwrap unavailable: user-bus functional leg not exercised on this host");
      return;
    }
    const base = scratch(".tmp-bus");
    let server: ReturnType<typeof spawn> | undefined;
    try {
      const { home, guard } = installGlobally(base);
      const runtime = join(base, "ru");
      const userBus = join(runtime, "bus");
      const userManager = join(runtime, "systemd/private");
      const dbusDir = join(base, "sd");
      const systemdDir = join(base, "ss");
      const systemBus = join(dbusDir, "system_bus_socket");
      const systemManager = join(systemdDir, "private");
      const lateSocket = join(systemdDir, "io.systemd.Late");
      const resolveDir = join(systemdDir, "resolve");
      const resolveSocket = join(resolveDir, "io.systemd.Resolve");
      const resolveMonitor = join(resolveDir, "io.systemd.Resolve.Monitor");
      const workspace = join(base, "ws");
      const ready = join(base, "servers-ready");
      const signal = join(workspace, "probe-started");
      const lateReady = join(workspace, "late-ready");
      mkdirSync(dirname(userManager), { recursive: true });
      mkdirSync(dbusDir, { recursive: true });
      mkdirSync(resolveDir, { recursive: true });
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(runtime, "secret"), "runtime secret");
      writeFileSync(join(resolveDir, "stub-resolv.conf"), "nameserver 127.0.0.53\n");
      writeFileSync(join(resolveDir, "resolv.conf"), "nameserver 127.0.0.53\n");
      const serverScript = join(base, "servers.mjs");
      writeFileSync(serverScript, `
import fs from "node:fs";
import net from "node:net";
const [readyPath, signalPath, lateReadyPath, latePath, initialJson] = process.argv.slice(2);
const initial = JSON.parse(initialJson);
let listening = 0;
for (const [label, path] of initial) net.createServer(socket => socket.end(label)).listen(path, () => { listening++; if (listening === initial.length) fs.writeFileSync(readyPath, "ready"); });
const timer = setInterval(() => { if (fs.existsSync(signalPath)) { clearInterval(timer); net.createServer(socket => socket.end("late")).listen(latePath, () => fs.writeFileSync(lateReadyPath, "ready")); } }, 25);
`);
      server = spawn(process.execPath, [serverScript, ready, signal, lateReady, lateSocket, JSON.stringify([
        ["user-bus", userBus], ["user-manager", userManager], ["system-bus", systemBus], ["system-manager", systemManager],
        ["resolve-socket", resolveSocket], ["resolve-monitor", resolveMonitor],
      ])], { stdio: "inherit" });
      await waitForFile(ready);
      const env = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${userBus},guid=user-bus-test` };
      const plan = planFor(base, home, guard, {
        env,
        longRuntime: true,
        systemBusPaths: [systemBus, systemManager],
        systemBusDirs: systemBusDirectories([dbusDir, systemdDir]),
        exposedPaths: ["io.systemd.Resolve", "stub-resolv.conf", "resolv.conf"].map(name => join(resolveDir, name)).filter(path => existsSync(path)),
        userBusPaths: userBusPaths(env),
      });
      // The private runtime of a deep workspace passes the AF_UNIX limit: this
      // leg only proves something while the mirrored names cannot be addressed directly.
      expect(Buffer.byteLength(join(plan.runtimeDir, "systemd/io.systemd.Manager"))).toBeGreaterThan(107);
      const fakeMuse = join(plan.workspace, "fake-muse-bus.mjs");
      writeFileSync(fakeMuse, `
import fs from "node:fs";
import net from "node:net";
import { spawnSync } from "node:child_process";
if (process.argv.includes("--version")) { console.log("fake-muse 0.0.0"); process.exit(0); }
const read = path => { try { fs.readFileSync(path); return "visible"; } catch (error) { return error.code; } };
const write = path => { try { fs.writeFileSync(path, "x"); return "written"; } catch (error) { return error.code; } };
const content = path => { try { return fs.readFileSync(path, "utf8"); } catch (error) { return error.code; } };
const connect = path => new Promise(resolve => { const socket = net.createConnection(path); let data = ""; socket.on("data", chunk => data += chunk); socket.once("end", () => resolve(data || "connected")); socket.once("error", error => resolve(error.code)); socket.setTimeout(3000, () => { socket.destroy(); resolve("timeout"); }); });
if (process.argv.includes("--connect-xdg")) { console.log(await connect(process.env.XDG_RUNTIME_DIR + "/bus")); process.exit(0); }
const sessionAddress = process.env.DBUS_SESSION_BUS_ADDRESS ?? "";
const sessionPath = sessionAddress.startsWith("unix:path=") ? sessionAddress.slice("unix:path=".length).split(",")[0] : "";
const before = {
  sessionAddress,
  systemAddress: process.env.DBUS_SYSTEM_BUS_ADDRESS ?? "",
  userBus: await connect(sessionPath),
  userManager: await connect(${JSON.stringify(userManager)}),
  xdgBus: await connect(process.env.XDG_RUNTIME_DIR + "/bus"),
  xdgManager: await connect(process.env.XDG_RUNTIME_DIR + "/systemd/private"),
  xdgAddressFits: Buffer.byteLength((process.env.XDG_RUNTIME_DIR ?? "") + "/systemd/io.systemd.Manager") <= 107,
  xdgBusChild: spawnSync(process.execPath, [process.argv[1], "--connect-xdg"], { encoding: "utf8", timeout: 10000 }).stdout.trim(),
  xdgWrite: write(process.env.XDG_RUNTIME_DIR + "/probe-file"),
  runtimeSecret: read(${JSON.stringify(join(runtime, "secret"))}),
  resolve: content(${JSON.stringify(join(resolveDir, "stub-resolv.conf"))}),
  resolveSocket: await connect(${JSON.stringify(resolveSocket)}),
  resolveMonitor: await connect(${JSON.stringify(resolveMonitor)}),
  resolvConf: content(${JSON.stringify(join(resolveDir, "resolv.conf"))}),
  systemBus: await connect(${JSON.stringify(systemBus)}),
  systemManager: await connect(${JSON.stringify(systemManager)}),
};
fs.writeFileSync(${JSON.stringify(signal)}, "go");
for (let attempt = 0; attempt < 200 && !fs.existsSync(${JSON.stringify(lateReady)}); attempt++) await new Promise(resolve => setTimeout(resolve, 25));
console.log("PROBE " + JSON.stringify({ ...before, lateCreated: fs.existsSync(${JSON.stringify(lateReady)}), lateSocket: await connect(${JSON.stringify(lateSocket)}) }));
`);
      const run = spawnSync(BWRAP, [
        "--unshare-pid", "--new-session", "--die-with-parent", ...plan.mounts, "--chdir", plan.workspace,
        "--setenv", "XDG_RUNTIME_DIR", plan.runtimeDir, ...systemBusArgs(), ...userBusArgs(env),
        "--", process.execPath, guard, readlinkSync("/proc/self/ns/pid"), home,
        JSON.stringify(plan.isolationBinds), process.execPath, fakeMuse,
      ], { cwd: plan.workspace, env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", timeout: 20_000 });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.stdout).toContain(`${MUSE_OUTER_CONTROL} {"state":"verified"`);
      const probe = JSON.parse(run.stdout.split("\n").find(line => line.startsWith("PROBE "))!.slice(6));
      expect(probe).toEqual({
        sessionAddress: env.DBUS_SESSION_BUS_ADDRESS,
        systemAddress: "unix:path=/dev/null",
        userBus: "user-bus",
        userManager: "user-manager",
        xdgBus: "user-bus",
        xdgManager: "user-manager",
        xdgAddressFits: true,
        xdgBusChild: "user-bus",
        xdgWrite: "written",
        runtimeSecret: "ENOENT",
        resolve: "nameserver 127.0.0.53\n",
        resolveSocket: "resolve-socket",
        resolveMonitor: "ENOENT",
        resolvConf: "nameserver 127.0.0.53\n",
        systemBus: "ECONNREFUSED",
        systemManager: "ECONNREFUSED",
        lateCreated: true,
        lateSocket: "ENOENT",
      });
      // The write through the address landed in the canonical runtime directory.
      expect(existsSync(join(plan.runtimeDir, "probe-file"))).toBe(true);
    } finally {
      server?.kill("SIGKILL");
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("Muse outer isolation parity with the other hosts (owner 09/12)", () => {
  const workspace = "/w/ws";
  const runDir = "/w/ws/.h2a/runs/r";
  const privateState = "/w/state";
  const at = (mounts: string[], ...tokens: string[]) => mounts.findIndex((_, index) =>
    tokens.every((token, offset) => mounts[index + offset] === token));

  it("masks /run/docker.sock with /dev/null once the policy compiles it", () => {
    // The parity of 09/12 kept the Docker socket reachable; #829 A3 removes it
    // through the compiler, so this leg now asserts the mask instead.
    const engineSockets = {
      engineSockets: "masked" as const, dirs: [], masks: ["/run/docker.sock"],
      setEnv: { DOCKER_HOST: "unix:///nonexistent/lane-has-no-engine" }, unsetEnv: ["DOCKER_CONTEXT"], shims: [],
    };
    const { mounts, isolationBinds } = museOuterMounts({
      workspace, runDir, privateState, masks: [], installRoots: [], engineSockets,
    });
    expect(isolationBinds).toContainEqual({
      source: "/dev/null", target: "/run/docker.sock", mode: "ro",
    });
    expect(at(mounts, "--ro-bind", "/dev/null", "/run/docker.sock")).toBe(mounts.length - 3);
    expect(at(mounts, "--ro-bind", "/run/docker.sock", "/run/docker.sock")).toBe(-1);
    const without = museOuterMounts({
      workspace, runDir, privateState, masks: [], installRoots: [],
    });
    expect(without.isolationBinds.some(bind => bind.target === "/run/docker.sock")).toBe(false);
  });

  it("binds the Git dir and common dir read-write, after the masks", () => {
    const gitDir = "/main/.git/worktrees/ws";
    const commonDir = "/main/.git";
    const mask = "/w/mask";
    const { mounts, isolationBinds } = museOuterMounts({
      workspace, runDir, privateState, masks: [mask], installRoots: [],
      gitDirs: [gitDir, commonDir],
    });
    expect(isolationBinds).toEqual(expect.arrayContaining([
      { source: gitDir, target: gitDir, mode: "rw" },
      { source: commonDir, target: commonDir, mode: "rw" },
    ]));
    const maskAt = at(mounts, "--tmpfs", mask);
    expect(at(mounts, "--bind", gitDir, gitDir)).toBeGreaterThan(maskAt);
    expect(at(mounts, "--bind", commonDir, commonDir)).toBeGreaterThan(maskAt);
  });

  it("resolves Git dirs from the workspace, dedupes them, and refuses / and HOME", () => {
    const base = repoScratch(".tmp-muse-git-resolve");
    try {
      const home = join(base, "home");
      const ws = join(base, "ws");
      const mainGit = join(base, "main", ".git");
      const worktreeGit = join(mainGit, "worktrees", "ws");
      const homeWs = join(home, "ws");
      mkdirSync(join(ws, ".git"), { recursive: true });
      mkdirSync(worktreeGit, { recursive: true });
      mkdirSync(join(homeWs, ".git"), { recursive: true });
      expect(resolveGitBindDirs(ws, home, ".git", ".git")).toEqual([realpathSync(join(ws, ".git"))]);
      expect(resolveGitBindDirs(ws, home, `${worktreeGit}\n`, mainGit)).toEqual([
        realpathSync(worktreeGit), realpathSync(mainGit),
      ]);
      expect(resolveGitBindDirs(ws, home, undefined, undefined)).toEqual([]);
      // A recognized repository requires both rev-parse results.
      expect(resolveGitBindDirs(ws, home, ".git", undefined)).toEqual([]);
      expect(resolveGitBindDirs(ws, home, undefined, ".git")).toEqual([]);
      expect(resolveGitBindDirs(ws, home, ".git", "")).toEqual([]);
      expect(() => resolveGitBindDirs(ws, home, mainGit, "/")).toThrow(/Git bind/);
      expect(() => resolveGitBindDirs(ws, home, mainGit, home)).toThrow(/Git bind/);
      expect(() => resolveGitBindDirs(homeWs, home, ".git", "..")).toThrow(/Git bind/);
      expect(() => resolveGitBindDirs(ws, home, mainGit, "/tmp")).toThrow(/Git bind/);
      expect(() => resolveGitBindDirs(ws, home, mainGit, "/proc")).toThrow(/Git bind/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses a Git dir that cannot be canonicalized and keeps significant spaces", () => {
    const base = repoScratch(".tmp-muse-git-canon");
    try {
      const home = join(base, "home");
      const ws = join(base, "ws");
      const mainGit = join(base, "main", ".git");
      mkdirSync(mainGit, { recursive: true });
      mkdirSync(ws, { recursive: true });
      expect(() => resolveGitBindDirs(ws, home, join(base, "missing", ".git"), mainGit)).toThrow(/Git bind/);
      const spacedGit = join(base, "git dir ");
      mkdirSync(spacedGit, { recursive: true });
      expect(resolveGitBindDirs(ws, home, `${spacedGit}\n`, mainGit)).toEqual([
        realpathSync(spacedGit), realpathSync(mainGit),
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses Git and Playwright binds covering protected roots or mask mounts", () => {
    const base = { workspace, runDir, privateState, installRoots: [] };
    expect(() => museOuterMounts({ ...base, masks: [], gitDirs: ["/"] })).toThrow(/Git bind/);
    expect(() => museOuterMounts({ ...base, masks: [], gitDirs: ["/tmp"] })).toThrow(/Git bind/);
    expect(() => museOuterMounts({ ...base, masks: [], gitDirs: ["/proc"] })).toThrow(/Git bind/);
    expect(() => museOuterMounts({ ...base, masks: [], gitDirs: ["/etc"] })).toThrow(/Git bind/);
    expect(() => museOuterMounts({ ...base, masks: ["/w/mask/sub"], gitDirs: ["/w/mask"] })).toThrow(/Git bind/);
    expect(() => museOuterMounts({ ...base, masks: ["/w/mask"], gitDirs: ["/w/mask"] })).toThrow(/Git bind/);
    expect(() => museOuterMounts({ ...base, masks: [], playwrightBrowsers: "/tmp" })).toThrow(/Playwright bind/);
    expect(() => museOuterMounts({ ...base, masks: [], playwrightBrowsers: "/" })).toThrow(/Playwright bind/);
    expect(() => museOuterMounts({
      ...base, masks: ["/w/mask/sub"], playwrightBrowsers: "/w/mask",
    })).toThrow(/Playwright bind/);
    expect(() => museOuterMounts({ ...base, masks: [], gitDirs: ["/tmp/repo/.git"] })).toThrow(/Git bind/);
    expect(() => museOuterMounts({ ...base, masks: ["/w/mask"], gitDirs: ["/w/mask/repo/.git"] })).toThrow(/Git bind/);
    expect(() => museOuterMounts({ ...base, masks: ["/w/mask"], playwrightBrowsers: "/w/mask/cache" })).toThrow(/Playwright bind/);
  });

  it("refuses parity binds overlapping system-bus masks and keeps disjoint parity and system-bus binds", () => {
    const base = { workspace, runDir, privateState, masks: [], installRoots: [] };
    // The parity binds land after every mask, so overlapping a system-bus
    // directory or socket would re-expose it behind the cut.
    expect(() => museOuterMounts({ ...base, systemBusDirs: ["/w/sys"], gitDirs: ["/w/sys/repo/.git"] })).toThrow(/Git bind/);
    expect(() => museOuterMounts({ ...base, systemBusPaths: ["/w/sys/private"], gitDirs: ["/w"] })).toThrow(/Git bind/);
    expect(() => museOuterMounts({ ...base, systemBusDirs: ["/w/sys"], playwrightBrowsers: "/w/sys/cache" })).toThrow(/Playwright bind/);
    // Disjoint, the two behaviours compose: the system socket is masked
    // inside its directory before the read-only remount, while the Git dir and
    // the Playwright cache stay bound after the masks, and the compiled policy
    // masks the Docker socket last.
    const plan = museOuterMounts({
      ...base,
      engineSockets: {
        engineSockets: "masked" as const, dirs: [], masks: ["/run/docker.sock"],
        setEnv: { DOCKER_HOST: "unix:///nonexistent/lane-has-no-engine" }, unsetEnv: ["DOCKER_CONTEXT"], shims: [],
      },
      systemBusDirs: ["/w/sys"], systemBusPaths: ["/w/sys/private"],
      gitDirs: ["/main/.git"], playwrightBrowsers: "/home/u/.cache/ms-playwright", env: {},
    });
    expect(plan.isolationBinds).toEqual(expect.arrayContaining([
      { target: "/w/sys", mode: "tmpfs" },
      { source: "/dev/null", target: "/w/sys/private", mode: "ro" },
      { source: "/main/.git", target: "/main/.git", mode: "rw" },
      { source: "/home/u/.cache/ms-playwright", target: "/home/u/.cache/ms-playwright", mode: "ro" },
      { source: "/dev/null", target: "/run/docker.sock", mode: "ro" },
    ]));
    expect(at(plan.mounts, "--ro-bind", "/dev/null", "/w/sys/private")).toBeLessThan(at(plan.mounts, "--remount-ro", "/w/sys"));
    expect(at(plan.mounts, "--bind", "/main/.git", "/main/.git")).toBeGreaterThan(at(plan.mounts, "--remount-ro", "/w/sys"));
    expect(at(plan.mounts, "--ro-bind", "/home/u/.cache/ms-playwright", "/home/u/.cache/ms-playwright"))
      .toBeGreaterThan(at(plan.mounts, "--remount-ro", "/w/sys"));
    expect(plan.mounts.filter((token, index) =>
      token === "--ro-bind" && plan.mounts[index + 1] === "/dev/null" && plan.mounts[index + 2] === "/w/sys/private"))
      .toHaveLength(1);
    expect(plan.setEnv).toEqual({ PLAYWRIGHT_BROWSERS_PATH: "/home/u/.cache/ms-playwright" });
  });

  it("rejects a Playwright cache symlink escaping the authorized cache directory", () => {
    const base = scratch(".tmp-muse-playwright-link");
    try {
      const home = join(base, "home");
      const candidate = join(home, ".cache", "ms-playwright");
      mkdirSync(join(home, ".cache"), { recursive: true });
      const outside = join(base, "outside");
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, candidate, "dir");
      expect(playwrightBrowsersDir(home)).toBeUndefined();
      rmSync(candidate, { force: true });
      const file = join(base, "browsers-file");
      writeFileSync(file, "not a directory");
      symlinkSync(file, candidate, "file");
      expect(playwrightBrowsersDir(home)).toBeUndefined();
      rmSync(candidate, { force: true });
      symlinkSync(join(base, "missing-target"), candidate, "dir");
      expect(playwrightBrowsersDir(home)).toBeUndefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("ignores inherited Git location variables when resolving the workspace repository", () => {
    // prepareMuseOuter refuses a workspace overlapping a protected root
    // (/tmp, /proc, /dev, /sys, /run, /etc, /usr). The admitted TMPDIR of
    // the confined test sandbox is the per-worker root under
    // /run/h2a-test/r, so a TMPDIR scratch workspace is refused there for
    // that reason alone, before any Git resolution. Build this fixture
    // under the repo-local .tmp view instead (writable in the sandbox,
    // like the archive suites), and skip only when even that location
    // overlaps a protected or system-temp root.
    const fixtureRoot = join(REPO_ROOT, ".tmp", "muse-git-env-unit");
    mkdirSync(fixtureRoot, { recursive: true });
    const base = realpathSync(mkdtempSync(join(fixtureRoot, "case-")));
    const refusedRoots = [
      "/tmp", "/proc", "/dev", "/sys", "/run", "/etc", "/usr",
      "/var/tmp", "/private/tmp", "/private/var/tmp",
    ];
    if (refusedRoots.some(root => base === root || base.startsWith(`${root}/`) || root.startsWith(`${base}/`))) {
      console.warn("[muse-outer.test] repo scratch overlaps a protected root: Git env leg not exercised");
      rmSync(base, { recursive: true, force: true });
      return;
    }
    const saved = {
      GIT_DIR: process.env.GIT_DIR, GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    };
    let launch: ReturnType<typeof prepareMuseOuter> | undefined;
    try {
      const ws = join(base, "ws");
      const other = join(base, "other");
      mkdirSync(ws, { recursive: true });
      mkdirSync(other, { recursive: true });
      // The fixture must not be created under an inherited Git location
      // variable: `git init` then initializes THAT repository, exits 0 and
      // leaves the workspace with no `.git` at all, which the launcher guard
      // rightly refuses before this test can reach its own property.
      const inherited = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"]
        .filter(key => process.env[key] !== undefined);
      if (inherited.length > 0) {
        console.warn(`[muse-outer.test] inherited ${inherited.join(", ")}: cleared for the repository fixture`);
      }
      for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"]) delete process.env[key];
      // Clear every Git location or discovery variable for the init child
      // itself, not only via process.env, so no inherited setting can
      // redirect the fixture repository creation.
      const initEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const key of [
        "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_CEILING_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX",
      ]) delete initEnv[key];
      for (const repo of [ws, other]) {
        const init = spawnSync("git", ["init", "-q", "--initial-branch=main", repo], {
          encoding: "utf8", timeout: 10_000, env: initEnv,
        });
        expect(init.status).toBe(0);
      }
      for (const repo of [ws, other]) {
        expect(lstatSync(join(repo, ".git"), { throwIfNoEntry: false })?.isDirectory()).toBe(true);
      }
      const runDir = join(ws, ".h2a", "runs", "r");
      mkdirSync(runDir, { recursive: true });
      process.env.GIT_DIR = join(other, ".git");
      process.env.GIT_COMMON_DIR = join(other, ".git");
      process.env.GIT_WORK_TREE = other;
      launch = prepareMuseOuter("muse", ["exec"], ws, runDir, "test");
      const binds = launch.trace.isolationBinds;
      expect(binds).toContainEqual({
        source: realpathSync(join(ws, ".git")), target: realpathSync(join(ws, ".git")), mode: "rw",
      });
      expect(binds.some(bind => bind.source?.startsWith(realpathSync(other)))).toBe(false);
    } finally {
      launch?.dispose();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("binds the real Playwright cache read-only and sets its env only when unset by the caller", () => {
    const base = repoScratch(".tmp-muse-playwright");
    try {
      const home = join(base, "home");
      const browsers = join(home, ".cache", "ms-playwright");
      mkdirSync(browsers, { recursive: true });
      expect(playwrightBrowsersDir(home)).toEqual(realpathSync(browsers));
      expect(playwrightBrowsersDir(join(base, "no-such-home"))).toBeUndefined();
      const mask = "/w/mask";
      const plan = museOuterMounts({
        workspace, runDir, privateState, masks: [mask], installRoots: [],
        playwrightBrowsers: browsers, env: {},
      });
      expect(plan.isolationBinds).toContainEqual({ source: browsers, target: browsers, mode: "ro" });
      expect(at(plan.mounts, "--ro-bind", browsers, browsers)).toBeGreaterThan(at(plan.mounts, "--tmpfs", mask));
      expect(plan.setEnv).toEqual({ PLAYWRIGHT_BROWSERS_PATH: browsers });
      const preset = museOuterMounts({
        workspace, runDir, privateState, masks: [], installRoots: [],
        playwrightBrowsers: browsers, env: { PLAYWRIGHT_BROWSERS_PATH: "/preset/browsers" },
      });
      expect(preset.setEnv).toEqual({});
      expect(preset.isolationBinds).toContainEqual({ source: browsers, target: browsers, mode: "ro" });
      const emptyPreset = museOuterMounts({
        workspace, runDir, privateState, masks: [], installRoots: [],
        playwrightBrowsers: browsers, env: { PLAYWRIGHT_BROWSERS_PATH: "" },
      });
      expect(emptyPreset.setEnv).toEqual({});
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

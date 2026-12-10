import { spawnSync } from "node:child_process";
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  maskedDirectories, MUSE_OUTER_CONTROL, museOuterMounts, ownInstallRoots,
  playwrightBrowsersDir, prepareMuseOuter, resolveGitBindDirs,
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

function planFor(base: string, home: string, guard: string) {
  const workspace = join(base, "ws");
  const runDir = join(workspace, ".h2a/runs/muse-own-install");
  const privateState = join(runDir, "muse-outer-state");
  mkdirSync(privateState, { recursive: true });
  const masks = maskedDirectories(home, {});
  const plan = museOuterMounts({
    workspace, runDir, privateState, masks, installRoots: ownInstallRoots(guard), dockerSocket: false,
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
      const { workspace, mounts, isolationBinds } = planFor(base, home, guard);
      const fakeMuse = join(workspace, "fake-muse.mjs");
      writeFileSync(fakeMuse, `
import fs from "node:fs";
if (process.argv.includes("--version")) { console.log("fake-muse 0.0.0"); process.exit(0); }
const read = path => { try { fs.readFileSync(path); return "visible"; } catch (error) { return error.code; } };
const write = path => { try { fs.writeFileSync(path, "x"); return "written"; } catch (error) { return error.code; } };
console.log("PROBE " + JSON.stringify({
  ssh: read(${JSON.stringify(join(home, ".ssh/id_test"))}),
  scopeSibling: read(${JSON.stringify(join(scope, "other/secret.txt"))}),
  outerPackage: read(${JSON.stringify(join(scope, "h2a/package.json"))}),
  guard: read(${JSON.stringify(guard)}),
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
        ssh: "ENOENT", scopeSibling: "ENOENT", outerPackage: "ENOENT", guard: "visible",
        installWrite: "EROFS", homeWrite: "EROFS", workspaceWrite: "written",
      });
    } finally {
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

  it("keeps /run/docker.sock reachable instead of masking it with /dev/null", () => {
    const { mounts, isolationBinds } = museOuterMounts({
      workspace, runDir, privateState, masks: [], installRoots: [], dockerSocket: true,
    });
    expect(isolationBinds).toContainEqual({
      source: "/run/docker.sock", target: "/run/docker.sock", mode: "ro",
    });
    expect(isolationBinds.some(bind => bind.source === "/dev/null")).toBe(false);
    expect(mounts).not.toContain("/dev/null");
    expect(at(mounts, "--ro-bind", "/run/docker.sock", "/run/docker.sock")).toBeGreaterThanOrEqual(0);
    const without = museOuterMounts({
      workspace, runDir, privateState, masks: [], installRoots: [], dockerSocket: false,
    });
    expect(without.isolationBinds.some(bind => bind.target === "/run/docker.sock")).toBe(false);
  });

  it("binds the Git dir and common dir read-write, after the masks", () => {
    const gitDir = "/main/.git/worktrees/ws";
    const commonDir = "/main/.git";
    const mask = "/w/mask";
    const { mounts, isolationBinds } = museOuterMounts({
      workspace, runDir, privateState, masks: [mask], installRoots: [], dockerSocket: false,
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
    const base = { workspace, runDir, privateState, installRoots: [], dockerSocket: false };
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
        workspace, runDir, privateState, masks: [mask], installRoots: [], dockerSocket: false,
        playwrightBrowsers: browsers, env: {},
      });
      expect(plan.isolationBinds).toContainEqual({ source: browsers, target: browsers, mode: "ro" });
      expect(at(plan.mounts, "--ro-bind", browsers, browsers)).toBeGreaterThan(at(plan.mounts, "--tmpfs", mask));
      expect(plan.setEnv).toEqual({ PLAYWRIGHT_BROWSERS_PATH: browsers });
      const preset = museOuterMounts({
        workspace, runDir, privateState, masks: [], installRoots: [], dockerSocket: false,
        playwrightBrowsers: browsers, env: { PLAYWRIGHT_BROWSERS_PATH: "/preset/browsers" },
      });
      expect(preset.setEnv).toEqual({});
      expect(preset.isolationBinds).toContainEqual({ source: browsers, target: browsers, mode: "ro" });
      const emptyPreset = museOuterMounts({
        workspace, runDir, privateState, masks: [], installRoots: [], dockerSocket: false,
        playwrightBrowsers: browsers, env: { PLAYWRIGHT_BROWSERS_PATH: "" },
      });
      expect(emptyPreset.setEnv).toEqual({});
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

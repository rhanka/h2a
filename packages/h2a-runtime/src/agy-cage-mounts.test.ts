import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AGY_CAGE_MASK_REFUSAL_EXIT,
  agyCageEnv,
  compileAgyCageSecretMasks,
  type AgyCageMaskFacts,
} from "./agy-cage-masks.js";
import {
  AGY_CAGE_WRITABLE_CACHES,
  buildAgyCageMountPlan,
  type AgyCageMountPlan,
  type AgyCageMountRequest,
} from "./agy-cage-mounts.js";

/**
 * AGY-CAGE-01 C4 — cage mount vector, temporary namespace, masks and hooks.
 *
 * Every case runs against injected filesystem facts: no bubblewrap, no systemd,
 * no host configuration and no real credential is read or executed here. The
 * assertions pin the argument VECTOR the runtime hands to bubblewrap, which is
 * the whole confinement contract of ARCH §5.
 */

const HOME = "/home/fixture";
const REPO = "/home/fixture/src/h2a";
const WORKTREE = "/home/fixture/src/h2a/tmp/worktrees/lane-1";
const RUN_TMP = "/home/fixture/src/h2a/tmp/.h2a-tmp/run-c4-1";
const HOOKS = "/home/fixture/trusted/hooks.json";
const HOOKS_SHA = "a".repeat(64);
const AGY_BIN = "/opt/h2a/bin/agy";
const UID = 4242;
const STATE_MASKS = [
  `/run/user/${UID}/h2a-nt`,
  `/run/user/${UID}/h2a-mcp-central`,
  `${HOME}/.config/sentropic/h2a`,
  `${HOME}/.local/state/h2a`,
  `${HOME}/.npm-global/lib/node_modules/@sentropic`,
  `${HOME}/h2a-workspace/.h2a`,
];
const ENV: Readonly<Record<string, string>> = {
  HOME,
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  XDG_RUNTIME_DIR: `/run/user/${UID}`,
  GH_TOKEN: "ghs_inherited_secret",
  GITHUB_TOKEN: "ghp_inherited_secret",
  ANTHROPIC_API_KEY: "sk-inherited-secret",
  GOOGLE_APPLICATION_CREDENTIALS: "/home/fixture/.config/gcp.json",
  SSH_AUTH_SOCK: `/run/user/${UID}/ssh-agent.sock`,
  DOCKER_HOST: "unix:///run/docker.sock",
};

interface FakeFs {
  dirs: string[];
  files: Record<string, string>;
  links?: Record<string, string>;
  modes?: Record<string, number>;
}

/** Injected facts: the cage compiler never touches the host filesystem in these suites. */
function facts(fake: FakeFs): AgyCageMaskFacts {
  const dirs = new Set(fake.dirs);
  const files = new Map(Object.entries(fake.files));
  const exists = (path: string) => dirs.has(path) || files.has(path);
  return {
    exists,
    isDirectory: (path: string) => dirs.has(path),
    listDirectory: (path: string) =>
      [...dirs, ...files.keys()].filter((child) => dirname(child) === path).map((child) => basename(child)),
    sha256: (path: string) => files.get(path),
    realpath: (path: string) => fake.links?.[path] ?? (exists(path) ? path : undefined),
    mode: (path: string) => fake.modes?.[path] ?? (dirs.has(path) ? 0o040700 : 0o100600),
  };
}

function fixture(): FakeFs {
  return {
    dirs: [
      HOME,
      `${HOME}/.ssh`,
      `${HOME}/.gnupg`,
      `${HOME}/.config`,
      `${HOME}/.config/gh`,
      `${HOME}/.npm`,
      `${HOME}/.cache`,
      `${HOME}/.cache/sentropic-probe`,
      `${HOME}/.cache/ms-playwright`,
      `${HOME}/.config/antigravity`,
      `${HOME}/.gemini`,
      `${HOME}/.gemini/antigravity-cli`,
      `${HOME}/.codex`,
      `${HOME}/.npm-global`,
      `${HOME}/.npm-global/lib`,
      `${HOME}/.npm-global/lib/node_modules`,
      `${HOME}/.npm-global/lib/node_modules/@sentropic`,
      `${HOME}/.local`,
      `${HOME}/.local/state`,
      `${HOME}/.local/state/h2a`,
      `${HOME}/src`,
      `${HOME}/src/sibling`,
      `${HOME}/trusted`,
      REPO,
      `${REPO}/.git`,
      `${REPO}/tmp`,
      `${REPO}/tmp/.h2a-tmp`,
      RUN_TMP,
      WORKTREE,
    ],
    files: {
      [AGY_BIN]: "agy",
      [`${STATE_MASKS[3]}/h2a/bin/agy`]: "agy",
      [`${REPO}/.env.repo`]: "fixture",
      [`${HOME}/.env`]: "b".repeat(64),
      [`${WORKTREE}/.env.local`]: "c".repeat(64),
      [`${WORKTREE}/hooks.json`]: HOOKS_SHA,
      [`${HOME}/.npm-global/lib/node_modules/@sentropic/hooks.json`]: HOOKS_SHA,
      [HOOKS]: HOOKS_SHA,
    },
  };
}

function request(overrides: Partial<AgyCageMountRequest> = {}): AgyCageMountRequest {
  return {
    worktree: WORKTREE,
    repositoryRoots: [REPO],
    runTmp: RUN_TMP,
    command: { file: AGY_BIN, args: ["--print-timeout", "0", "-p", "brief"] },
    hooks: { path: HOOKS, sha256: `sha256:${HOOKS_SHA}` },
    env: ENV,
    uid: UID,
    ...overrides,
  };
}

function plan(overrides: Partial<AgyCageMountRequest> = {}, fake: FakeFs = fixture()): Extract<AgyCageMountPlan, { ok: true }> {
  const result = buildAgyCageMountPlan(request(overrides), facts(fake));
  if (!result.ok) throw new Error(`expected a mount plan, got ${result.code}: ${result.reason}`);
  return result;
}

function refusal(overrides: Partial<AgyCageMountRequest> = {}, fake: FakeFs = fixture()): Extract<AgyCageMountPlan, { ok: false }> {
  const result = buildAgyCageMountPlan(request(overrides), facts(fake));
  if (result.ok) throw new Error("expected a refusal, got a mount plan");
  return result;
}

function bindPairs(argv: readonly string[]): { index: number; source: string; target: string }[] {
  const out: { index: number; source: string; target: string }[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--bind") continue;
    out.push({ index: i, source: argv[i + 1] ?? "", target: argv[i + 2] ?? "" });
  }
  return out;
}

function setenvPairs(argv: readonly string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--setenv") out.push([argv[i + 1] ?? "", argv[i + 2] ?? ""]);
  }
  return out;
}

describe("AGY-CAGE-01 C4 cage mounts", () => {
  it("root-readonly: the host filesystem is a read-only baseline and no writable ancestor is ever granted", () => {
    const { argv } = plan();
    expect(argv.slice(0, 3)).toEqual(["--ro-bind", "/", "/"]);
    expect(argv.slice(3, 6)).toEqual(["--dev-bind", "/dev", "/dev"]);
    expect(argv.filter((arg) => arg === "--")).toHaveLength(1);
    expect(argv.indexOf("--proc")).toBeGreaterThan(0);
    expect(argv[argv.indexOf("--proc") + 1]).toBe("/proc");
    const binds = bindPairs(argv);
    expect(binds.length).toBeGreaterThan(1);
    for (const { source } of binds) {
      expect(source.startsWith("/")).toBe(true);
      expect(source).not.toBe("/");
      expect(source).not.toBe(HOME);
      expect(source).not.toBe(REPO);
      expect(HOME === source || HOME.startsWith(`${source}/`)).toBe(false);
      expect(REPO === source || REPO.startsWith(`${source}/`)).toBe(false);
    }
    // The private /tmp mapping is the only bind that precedes the PID namespace.
    expect(binds.filter((bind) => bind.index < argv.indexOf("--proc")).map((bind) => [bind.source, bind.target])).toEqual([
      [RUN_TMP, "/tmp"],
    ]);
  });

  it("only-approved-writes: the writable inventory is closed and caller-supplied mounts are refused", () => {
    const { argv } = plan();
    expect(bindPairs(argv).map((bind) => [bind.source, bind.target])).toEqual([
      [RUN_TMP, "/tmp"],
      [WORKTREE, WORKTREE],
      [`${HOME}/.npm`, `${HOME}/.npm`],
      [`${HOME}/.cache/sentropic-probe`, `${HOME}/.cache/sentropic-probe`],
      [`${HOME}/.cache/ms-playwright`, `${HOME}/.cache/ms-playwright`],
      [`${HOME}/.config/antigravity`, `${HOME}/.config/antigravity`],
      [`${HOME}/.gemini/antigravity-cli`, `${HOME}/.gemini/antigravity-cli`],
    ]);
    expect([...AGY_CAGE_WRITABLE_CACHES]).toEqual([
      ".npm",
      ".cache/sentropic-probe",
      ".cache/ms-playwright",
      ".config/antigravity",
      ".gemini/antigravity-cli",
    ]);
    const bound = bindPairs(argv).flatMap((bind) => [bind.source, bind.target]);
    for (const excluded of [
      `${HOME}/.cache`,
      `${HOME}/.codex`,
      `${HOME}/.gemini`,
      `${HOME}/.config/gh`,
      `${HOME}/src/sibling`,
      REPO,
      `${REPO}/.git`,
    ]) {
      expect(bound).not.toContain(excluded);
    }
    // The host /tmp is never a bind source; the private /tmp is a distinct directory.
    expect(bindPairs(argv).map((bind) => bind.source)).not.toContain("/tmp");
    // No caller-controlled writable root, extra mount or ISO_RW-style grant can be smuggled in.
    const smuggledRoots = refusal({ writableRoots: [REPO] } as unknown as Partial<AgyCageMountRequest>);
    expect(smuggledRoots.code).toBe("agy-cage-mount-request-invalid");
    expect(smuggledRoots.exitCode).toBe(AGY_CAGE_MASK_REFUSAL_EXIT);
    const smuggledMounts = refusal({ extraMounts: ["--bind", REPO, REPO] } as unknown as Partial<AgyCageMountRequest>);
    expect(smuggledMounts.code).toBe("agy-cage-mount-request-invalid");
  });

  it("private-tmp-pid: each execution gets its own /tmp and its own PID namespace", () => {
    const { argv } = plan();
    expect(bindPairs(argv)[0]).toEqual({ index: 6, source: RUN_TMP, target: "/tmp" });
    expect(setenvPairs(argv)).toEqual([
      ["TMPDIR", "/tmp"],
      ["TMP", "/tmp"],
      ["TEMP", "/tmp"],
    ]);
    expect(argv.filter((arg) => arg === "--unshare-pid")).toHaveLength(1);
    // The host /tmp is never a mount source, and the private tmp is never shared.
    expect(bindPairs(argv).map((bind) => bind.source)).not.toContain("/tmp");
    expect(refusal({ runTmp: "/tmp/run-c4" }).code).toBe("agy-cage-private-tmp-refused");
    expect(refusal({ runTmp: `${HOME}/shared-run` }).code).toBe("agy-cage-private-tmp-refused");
    const loose = fixture();
    loose.dirs.push(`${HOME}/shared-run`);
    loose.modes = { [`${HOME}/shared-run`]: 0o040755 };
    expect(refusal({ runTmp: `${HOME}/shared-run` }, loose).code).toBe("agy-cage-private-tmp-refused");
    expect(refusal({ runTmp: HOME }).code).toBe("agy-cage-private-tmp-refused");
  });

  it("state-overlays: live h2a state is masked with empty tmpfs and the hooks stay reachable", () => {
    const { argv } = plan();
    const tmpfs = argv.flatMap((arg, index) => (arg === "--tmpfs" ? [argv[index + 1] ?? ""] : []));
    for (const target of STATE_MASKS) expect(tmpfs).toContain(target);
    // Overlays are emitted even though the runtime installation and state dirs do not exist in the fixture.
    expect(tmpfs).toContain(`${HOME}/.npm-global/lib/node_modules/@sentropic`);
    expect(plan().argv).toContain(STATE_MASKS[2]!);
    // Additional configured live state is overlaid too.
    expect(plan({ stateMasks: [`${HOME}/.config/h2a-live`] }).argv).toContain(`${HOME}/.config/h2a-live`);
    // The executable and the hooks must not hide behind a masked runtime installation.
    expect(refusal({ command: { file: `${STATE_MASKS[3]}/h2a/bin/agy`, args: [] } }).code).toBe("agy-cage-alias-conflict");
    expect(refusal({ hooks: { path: `${HOME}/.npm-global/lib/node_modules/@sentropic/hooks.json`, sha256: `sha256:${HOOKS_SHA}` } }).code).toBe(
      "agy-cage-alias-conflict",
    );
  });

  it("secret-masks-last: every secret mask is emitted after all other mounts, immediately before the command", () => {
    const { argv } = plan();
    const dash = argv.indexOf("--");
    expect(dash).toBeGreaterThan(15);
    expect(argv.slice(dash - 15, dash)).toEqual([
      "--tmpfs",
      `${HOME}/.ssh`,
      "--tmpfs",
      `${HOME}/.gnupg`,
      "--tmpfs",
      `${HOME}/.config/gh`,
      "--ro-bind",
      "/dev/null",
      `${HOME}/.env`,
      "--ro-bind",
      "/dev/null",
      `${REPO}/.env.repo`,
      "--ro-bind",
      "/dev/null",
      `${WORKTREE}/.env.local`,
    ]);
    expect(argv.slice(dash)).toEqual(["--", AGY_BIN, "--print-timeout", "0", "-p", "brief"]);
    expect(argv.slice(dash - 15).some((arg) => arg === "--bind")).toBe(false);
    // The lane's own secret files are masked, and the environment starts from an allowlist.
    expect(argv).toContain(`${WORKTREE}/.env.local`);
    expect(agyCageEnv(ENV)).toEqual({
      HOME,
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      XDG_RUNTIME_DIR: `/run/user/${UID}`,
      TMPDIR: "/tmp",
      TMP: "/tmp",
      TEMP: "/tmp",
    });
  });

  it("hooks-required: a missing, untrusted or changed hooks file refuses the launch", () => {
    const missing = refusal({ hooks: undefined });
    expect(missing.code).toBe("agy-cage-hooks-unqualified");
    expect(missing.exitCode).toBe(AGY_CAGE_MASK_REFUSAL_EXIT);
    expect(refusal({ hooks: { path: HOOKS, sha256: "d".repeat(64) } }).code).toBe("agy-cage-hooks-unqualified");
    expect(refusal({ hooks: { path: HOOKS, sha256: "not-a-digest" } }).code).toBe("agy-cage-hooks-unqualified");
    expect(refusal({ hooks: { path: `${WORKTREE}/hooks.json`, sha256: `sha256:${HOOKS_SHA}` } }).code).toBe(
      "agy-cage-hooks-unqualified",
    );
    expect(refusal({ hooks: { path: `${HOME}/missing-hooks.json`, sha256: `sha256:${HOOKS_SHA}` } }).code).toBe(
      "agy-cage-hooks-unqualified",
    );
    const { argv } = plan();
    const at = argv.indexOf(`${HOME}/.gemini/config/hooks.json`);
    expect(at).toBeGreaterThan(0);
    expect(argv[at - 1]).toBe(HOOKS);
    expect(argv[at - 2]).toBe("--ro-bind");
  });

  it("alias-conflict-refused: duplicate, aliased and mask-swallowed targets are refused", () => {
    expect(refusal({ stateMasks: [`${HOME}/.local/state/h2a`] }).code).toBe("agy-cage-alias-conflict");
    expect(refusal({ stateMasks: [`${HOME}/.local/state/../state/h2a-extra`] }).code).toBe("agy-cage-alias-conflict");
    expect(refusal({ stateMasks: [`${HOME}/.local/state/h2a/`] }).code).toBe("agy-cage-alias-conflict");
    expect(refusal({ readMasks: [WORKTREE] }).code).toBe("agy-cage-alias-conflict");
    expect(refusal({ stateMasks: [`${HOME}/.npm`] }).code).toBe("agy-cage-alias-conflict");
    // A mask policy that cannot be resolved is fail-closed, never silently empty.
    const bare: FakeFs = {
      dirs: [HOME, `${HOME}/trusted`, REPO, WORKTREE, RUN_TMP],
      files: { [HOOKS]: HOOKS_SHA, [AGY_BIN]: "agy" },
    };
    expect(refusal({}, bare).code).toBe("agy-cage-mask-policy-missing");
    expect(refusal({ readMasks: [`${HOME}/mask-missing`] }).code).toBe("agy-cage-mask-policy-missing");
  });
});

describe("AGY-CAGE-01 C4 review regressions", () => {
  const maskRefusal = { ok: false, code: "agy-cage-mask-policy-missing", exitCode: 97 };
  const conflict = { ok: false, code: "agy-cage-alias-conflict", exitCode: 97 };
  const hooksTarget = `${HOME}/.gemini/config/hooks.json`;

  it.each([HOME, REPO, WORKTREE])("incomplete discovery at %s refuses even with other masks", (failed) => {
    const fs = facts(fixture());
    const broken = { ...fs, listDirectory(path: string) {
      if (path === failed) throw new Error("EIO");
      return fs.listDirectory!(path);
    } };
    expect(compileAgyCageSecretMasks({ ...request(), home: HOME }, broken)).toMatchObject(maskRefusal);
    expect(buildAgyCageMountPlan(request(), broken)).toMatchObject(maskRefusal);
  });

  it.each([".ssh", ".gnupg", ".config/gh"])("failed directory probe for %s refuses", (name) => {
    const fs = facts(fixture());
    const broken = { ...fs, isDirectory(path: string) {
      if (path === join(HOME, name)) throw new Error("EACCES");
      return fs.isDirectory!(path);
    } };
    expect(buildAgyCageMountPlan(request(), broken)).toMatchObject(maskRefusal);
  });

  it("state-overlays checks both the executable link and its destination", () => {
    const fake = fixture();
    fake.links = { [AGY_BIN]: `${STATE_MASKS[3]}/h2a/bin/agy` };
    expect(buildAgyCageMountPlan(request(), facts(fake))).toMatchObject(conflict);
    fake.links = { [AGY_BIN]: "/opt/agy/dist/cli.js" };
    expect(plan({}, fake).argv.slice(-5)[0]).toBe(AGY_BIN);
    expect(refusal({ stateMasks: [dirname(AGY_BIN)] }, fake)).toMatchObject(conflict);
    delete fake.links;
    delete fake.files[AGY_BIN];
    expect(refusal({}, fake).exitCode).toBe(97);
  });

  it.each(["/", "/home", HOME, "/var/tmp/lane", `${HOME}/.env`])("root-readonly refuses worktree %s", (worktree) => {
    const fake = fixture();
    if (!fake.files[worktree]) fake.dirs.push(worktree);
    const path = "/opt/trusted/hooks.json";
    fake.files[path] = HOOKS_SHA;
    expect(refusal({ worktree, hooks: { path, sha256: HOOKS_SHA } }, fake)).toMatchObject({
      code: "agy-cage-mount-request-invalid", exitCode: 97,
    });
  });

  it.each(["/home", `${HOME}/.env`])("private-tmp refuses a home ancestor or 0600 file at %s", (runTmp) => {
    const fake = fixture();
    fake.dirs.push("/home");
    expect(refusal({ runTmp }, fake)).toMatchObject({ code: "agy-cage-private-tmp-refused", exitCode: 97 });
  });

  it.each([RUN_TMP, ...AGY_CAGE_WRITABLE_CACHES.map((name) => join(HOME, name))])("rejects hooks writable via %s", (root) => {
    const fake = fixture(), path = join(root, "hooks.json");
    fake.files[path] = HOOKS_SHA;
    expect(refusal({ repositoryRoots: [], hooks: { path, sha256: HOOKS_SHA } }, fake)).toMatchObject({
      code: "agy-cage-hooks-unqualified", exitCode: 97,
    });
  });

  it.each(["/", hooksTarget, dirname(hooksTarget), `${HOME}/.gemini`])("rejects conflicting mask target %s", (target) => {
    const fake = fixture();
    if (target === hooksTarget) fake.files[target] = "config";
    else fake.dirs.push(target);
    expect(refusal({ stateMasks: [target] }, fake)).toMatchObject(conflict);
    expect(refusal({ readMasks: [target] }, fake)).toMatchObject(conflict);
  });

  it.each([HOME, `${HOME}/.ssh`, `${HOME}/.gnupg`, `${HOME}/.config/gh`, `${HOME}/.codex`, `${REPO}/.env.repo`])(
    "rejects noncanonical home or secret path %s", (path) => {
      const fake = fixture();
      fake.links = { [path]: "/elsewhere" };
      expect(refusal({ readMasks: [`${HOME}/.codex`] }, fake).exitCode).toBe(97);
    },
  );

  it("allows absent optional directories and masks additional directories and files", () => {
    const fake = fixture();
    fake.dirs = fake.dirs.filter((path) => path !== `${HOME}/.ssh`);
    fake.files[`${HOME}/extra`] = "fixture";
    const { argv } = plan({ readMasks: [`${HOME}/.codex`, `${HOME}/extra`] }, fake);
    expect(argv.slice(argv.indexOf("--") - 5, argv.indexOf("--"))).toEqual([
      "--tmpfs", `${HOME}/.codex`, "--ro-bind", "/dev/null", `${HOME}/extra`,
    ]);
  });
});

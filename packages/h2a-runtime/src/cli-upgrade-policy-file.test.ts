import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CLI_UPGRADE_POLICY_BASE, CLI_UPGRADE_POLICY_SCHEMA } from "./cli-upgrade-policy.js";
import {
  CLI_UPGRADE_POLICY_CONFIG_KEY,
  CLI_UPGRADE_POLICY_ENV,
  cliUpgradePolicyPath,
  readCliUpgradePolicyFile,
  sameFileIdentity,
} from "./cli-upgrade-policy-file.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    closeSync: vi.fn(fs.closeSync),
    fstatSync: vi.fn(fs.fstatSync),
    lstatSync: vi.fn(fs.lstatSync),
    openSync: vi.fn(fs.openSync),
    readFileSync: vi.fn(fs.readFileSync),
    realpathSync: vi.fn(fs.realpathSync),
  };
});

// The unmocked filesystem, so a test can name the real call it is about to interpose on.
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

/** The binding the reader uses, so a test states what it can prove on this platform. */
const PROC_FD = existsSync("/proc/self/fd");

/** A real Stats carrying patched fields (e.g. foreign `uid` or bind-mount `dev`/`ino`). */
function withStat(stats: Stats, patch: Partial<Pick<Stats, "uid" | "dev" | "ino">>): Stats {
  return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, patch);
}
function withUid(stats: Stats, uid: number): Stats {
  return withStat(stats, { uid });
}

// Inside the confined bwrap --unshare-user test sandbox, host UID 0 is unmapped in uid_map so `/`
// reports overflowuid 65534. Normalize ONLY `/` in the default test harness; production code
// strictly checks `/` UID with no exemption (verified by the dedicated `/` UID refusal test).
const ROOT_STAT = realFs.lstatSync("/");
const USERNS_UNMAPPED_ROOT = (() => {
  if (ROOT_STAT.uid !== 65534) return false;
  try {
    return !realFs.readFileSync("/proc/self/uid_map", "utf8").split("\n").some((line) => /^\s*0\s+/.test(line));
  } catch {
    return false;
  }
})();
const defaultFstatSync = ((fd: number, options?: Parameters<typeof realFs.fstatSync>[1]) => {
  const stats = realFs.fstatSync(fd, options as never) as Stats;
  if (USERNS_UNMAPPED_ROOT && stats.dev === ROOT_STAT.dev && stats.ino === ROOT_STAT.ino && stats.uid === 65534) {
    return withUid(stats, 0);
  }
  return stats;
}) as typeof fstatSync;
vi.mocked(fstatSync).mockImplementation(defaultFstatSync);

// Fictitious fixtures only: no test reads the operator's real policy file, and every path
// below is created by the test inside the marked state root (never /tmp).
const STATE_ROOT = (() => {
  const root = process.env.H2A_TEST_STATE_ROOT;
  if (!root) throw new Error("H2A_TEST_STATE_ROOT is required: cli upgrade policy fixtures live outside /tmp");
  return root;
})();
const roots: string[] = [];

function tempRoot(prefix = "cli-upgrade-policy-"): string {
  const root = realpathSync(mkdtempSync(join(STATE_ROOT, prefix)));
  roots.push(root);
  return root;
}

const owner = { decision: "auto", by: "owner", at: "2027-01-12T09:14:00Z", questionId: "q-3f9a" };

function document(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: CLI_UPGRADE_POLICY_SCHEMA,
    recipient: "swarm",
    default: { channel: "installed" },
    cli: { codex: { channel: "latest" } },
    restart: { cooldownHours: 6 },
    answers: { "install.available": { claude: { ...owner } } },
    grants: [],
    ...overrides,
  };
}

function writePolicy(directory: string, name = "cli-upgrade-policy.json", mode = 0o600, doc: unknown = document()): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const path = join(directory, name);
  writeFileSync(path, JSON.stringify(doc), { mode });
  chmodSync(path, mode);
  return path;
}

afterEach(() => {
  vi.mocked(fstatSync).mockImplementation(defaultFstatSync);
  vi.mocked(lstatSync).mockImplementation(realFs.lstatSync);
  vi.mocked(openSync).mockImplementation(realFs.openSync);
  vi.mocked(closeSync).mockImplementation(realFs.closeSync);
  vi.mocked(realpathSync).mockImplementation(realFs.realpathSync);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("CLI upgrade policy file trust check (W11, design 3.2)", () => {
  it("reads a trusted operator file through one descriptor and merges it", () => {
    const root = tempRoot();
    const path = writePolicy(root);
    for (const fsCall of [fstatSync, readFileSync, closeSync]) vi.mocked(fsCall).mockClear();

    const read = readCliUpgradePolicyFile(path, { laneWritableRoots: [] });

    expect(read.notices).toEqual([]);
    expect(read.source).toBe("file");
    expect(read.policy.answers["install.available"].claude.decision).toBe("auto");
    expect(read.policy.cli.codex.channel).toBe("latest");
    const [fd] = vi.mocked(readFileSync).mock.calls[0]!;
    expect(typeof fd).toBe("number");
    expect(fstatSync).toHaveBeenCalledWith(fd);
    expect(closeSync).toHaveBeenCalledWith(fd);
    const order = (call: typeof fstatSync | typeof readFileSync | typeof closeSync) => vi.mocked(call).mock.invocationCallOrder.at(-1)!;
    expect(order(fstatSync)).toBeLessThan(order(readFileSync));
    expect(order(readFileSync)).toBeLessThan(order(closeSync));
  });

  it("gives the base policy and exactly one notice for a group-writable file", () => {
    const root = tempRoot();
    const path = writePolicy(root, "cli-upgrade-policy.json", 0o620);

    const read = readCliUpgradePolicyFile(path, { laneWritableRoots: [] });

    expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(read.source).toBe("base");
    expect(read.notices).toHaveLength(1);
    expect(read.notices[0].rule).toBe(2);
    expect(read.notices[0].detail).toMatch(/writable/i);
    expect(read.notices[0].recipient).toBe("swarm");
  });

  it("gives the base policy and exactly one notice for a symbolic link, at the file or above it", () => {
    const root = tempRoot();
    const trusted = writePolicy(join(root, "config"));
    const linked = join(root, "alias.json");
    symlinkSync(trusted, linked);
    const throughLink = readCliUpgradePolicyFile(linked, { laneWritableRoots: [] });
    expect(throughLink.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(throughLink.notices).toHaveLength(1);
    expect(throughLink.notices[0].rule).toBe(3);

    const parentLink = join(root, "parent-link");
    symlinkSync(join(root, "config"), parentLink);
    const throughParent = readCliUpgradePolicyFile(join(parentLink, "cli-upgrade-policy.json"), { laneWritableRoots: [] });
    expect(throughParent.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(throughParent.notices).toHaveLength(1);
    expect(throughParent.notices[0].rule).toBe(3);
  });

  it("gives the base policy and exactly one notice for a path under a lane-writable root", () => {
    const root = tempRoot();
    const lane = join(root, "lanes", "demo-lane-3");
    const path = writePolicy(lane);

    const read = readCliUpgradePolicyFile(path, { laneWritableRoots: [join(root, "lanes")] });

    expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(read.source).toBe("base");
    expect(read.notices).toHaveLength(1);
    expect(read.notices[0].rule).toBe(4);
    expect(read.notices[0].detail).toMatch(/lane-writable/i);

    const nested = readCliUpgradePolicyFile(path, { laneWritableRoots: [root] });
    expect(nested.notices).toHaveLength(1);
    expect(nested.notices[0].rule).toBe(4);
  });

  it("gives the base policy and exactly one notice for a foreign owner or a write-shared directory", () => {
    const root = tempRoot();
    const path = writePolicy(root);
    const foreign = readCliUpgradePolicyFile(path, { laneWritableRoots: [], ownerUid: 4242 });
    expect(foreign.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(foreign.notices).toHaveLength(1);
    expect(foreign.notices[0].rule).toBe(1);

    const shared = join(root, "shared");
    const inside = writePolicy(shared);
    chmodSync(shared, 0o770);
    const writeShared = readCliUpgradePolicyFile(inside, { laneWritableRoots: [] });
    expect(writeShared.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(writeShared.notices).toHaveLength(1);
    expect(writeShared.notices[0].rule).toBe(2);
    chmodSync(shared, 0o700);
  });

  it("gives the base policy and no notice when the operator wrote no file", () => {
    const root = tempRoot();

    const read = readCliUpgradePolicyFile(join(root, "absent.json"), { laneWritableRoots: [] });

    expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(read.source).toBe("base");
    expect(read.notices).toEqual([]);
  });

  it("takes the path from one operator-level key and refuses a relative or traversing path", () => {
    const root = tempRoot();
    const path = writePolicy(root);
    expect(cliUpgradePolicyPath({ [CLI_UPGRADE_POLICY_ENV]: path }, {})).toBe(path);
    expect(cliUpgradePolicyPath({}, { [CLI_UPGRADE_POLICY_CONFIG_KEY]: { path } })).toBe(path);
    expect(cliUpgradePolicyPath({ [CLI_UPGRADE_POLICY_ENV]: path }, { [CLI_UPGRADE_POLICY_CONFIG_KEY]: { path: "/operator/wins.json" } })).toBe(path);
    expect(() => cliUpgradePolicyPath({}, {})).toThrow(/no cli upgrade policy path/i);
    expect(() => cliUpgradePolicyPath({}, { [CLI_UPGRADE_POLICY_CONFIG_KEY]: { path: "cli-upgrade-policy.json" } })).toThrow(/absolute/i);

    const relative = readCliUpgradePolicyFile("cli-upgrade-policy.json", { laneWritableRoots: [] });
    expect(relative.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(relative.notices).toHaveLength(1);
    expect(relative.notices[0].rule).toBe(5);
    const traversing = readCliUpgradePolicyFile(`${root}/../${root.split("/").at(-1)}/cli-upgrade-policy.json`, { laneWritableRoots: [] });
    expect(traversing.notices).toHaveLength(1);
    expect(traversing.notices[0].rule).toBe(5);
  });

  it("keeps the base policy when the trusted file is not valid JSON", () => {
    const root = tempRoot();
    const path = join(root, "cli-upgrade-policy.json");
    writeFileSync(path, "{ not json", { mode: 0o600 });
    chmodSync(path, 0o600);

    const read = readCliUpgradePolicyFile(path, { laneWritableRoots: [] });

    expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(read.notices).toEqual([]);
    expect(read.ignored).toHaveLength(1);
    expect(read.ignored[0].path).toBe("file");
  });

  it("refuses the file a concurrent substitution landed in the descriptor, not the path it walked", () => {
    const root = tempRoot();
    const path = writePolicy(join(root, "operator", "config"));
    const lane = join(root, "lanes");
    const hostile = writePolicy(join(lane, "demo-lane-4"), "cli-upgrade-policy.json", 0o600, document({ default: { channel: "hostile" } }));
    const opened: string[] = [];
    // Intercept the final file open and hand back a descriptor from a lane-writable tree.
    vi.mocked(openSync).mockImplementation(((target: string, flags: number) => {
      if (target.endsWith("/cli-upgrade-policy.json")) {
        opened.push(hostile);
        return realFs.openSync(hostile, flags);
      }
      return realFs.openSync(target, flags);
    }) as typeof openSync);

    const read = readCliUpgradePolicyFile(path, { laneWritableRoots: [lane] });

    expect(opened).toEqual([hostile]);
    expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(read.source).toBe("base");
    expect(read.notices).toHaveLength(1);
    expect(read.notices[0].rule).toBe(PROC_FD ? 4 : 3);
    expect(read.notices[0].detail).toMatch(PROC_FD ? /lane-writable/i : /proc\/self\/fd/i);
  });

  it("checks the owner of every ancestor on its opened descriptor, not only the immediate parent", () => {
    const root = tempRoot();
    const higher = join(root, "operator");
    const path = writePolicy(join(higher, "config"));
    expect(readCliUpgradePolicyFile(path, { laneWritableRoots: [] }).notices).toEqual([]);

    const higherStat = realFs.lstatSync(higher);
    vi.mocked(fstatSync).mockImplementation(((fd: number) => {
      const stats = defaultFstatSync(fd);
      return stats.dev === higherStat.dev && stats.ino === higherStat.ino ? withUid(stats, 4242) : stats;
    }) as typeof fstatSync);
    const read = readCliUpgradePolicyFile(path, { laneWritableRoots: [] });
    expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(read.source).toBe("base");
    expect(read.notices).toHaveLength(1);
    expect(read.notices[0].rule).toBe(1);
    expect(read.notices[0].detail).toContain("4242");
  });

  it("keeps the root exception for directories and refuses a policy file owned by root", () => {
    const root = tempRoot();
    const path = writePolicy(root);

    const dirStat = realFs.lstatSync(dirname(path));
    vi.mocked(fstatSync).mockImplementation(((fd: number) => {
      const stats = defaultFstatSync(fd);
      return stats.dev === dirStat.dev && stats.ino === dirStat.ino ? withUid(stats, 0) : stats;
    }) as typeof fstatSync);
    expect(readCliUpgradePolicyFile(path, { laneWritableRoots: [] }).notices).toEqual([]);

    vi.mocked(fstatSync).mockImplementation((fd: number) => withUid(defaultFstatSync(fd), 0));
    const read = readCliUpgradePolicyFile(path, { laneWritableRoots: [] });
    expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(read.source).toBe("base");
    expect(read.notices).toHaveLength(1);
    expect(read.notices[0].rule).toBe(1);
    expect(read.notices[0].detail).toMatch(/policy file owned by uid 0/i);
  });

  it("refuses a symlinked ancestor swapped between path inspection and open (TOCTOU)", () => {
    const root = tempRoot();
    const configDir = join(root, "operator", "config");
    const path = writePolicy(configDir);
    const evilDir = join(root, "evil");
    writePolicy(evilDir, "cli-upgrade-policy.json", 0o600, document({ default: { channel: "evil" } }));
    let swapped = false;
    vi.mocked(openSync).mockImplementation(((target: string, flags: number) => {
      if (!swapped && (target.endsWith("/config") || target.endsWith("/cli-upgrade-policy.json"))) {
        swapped = true;
        renameSync(configDir, `${configDir}.orig`);
        symlinkSync(evilDir, configDir);
      }
      return realFs.openSync(target, flags);
    }) as typeof openSync);

    const read = readCliUpgradePolicyFile(path, { laneWritableRoots: [] });

    expect(swapped).toBe(true);
    expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(read.source).toBe("base");
    expect(read.notices).toHaveLength(1);
    expect(read.notices[0].rule).toBe(3);
  });

  it("refuses a bind-mount-like alias sharing dev/ino with a lane-writable root and unresolvable roots", () => {
    const root = tempRoot();
    const operator = join(root, "operator");
    const lane = join(root, "lane");
    mkdirSync(lane, { mode: 0o700 });
    const path = writePolicy(operator);
    const opStat = realFs.lstatSync(operator);
    const laneStat = realFs.lstatSync(lane);

    expect(sameFileIdentity(laneStat, { dev: laneStat.dev, ino: laneStat.ino })).toBe(true);
    expect(sameFileIdentity(opStat, laneStat)).toBe(false);

    // Distinct non-symlink paths: only dev/ino reveals that `operator` aliases `lane`.
    vi.mocked(fstatSync).mockImplementation(((fd: number) => {
      const stats = defaultFstatSync(fd);
      return stats.dev === opStat.dev && stats.ino === opStat.ino
        ? withStat(stats, { dev: laneStat.dev, ino: laneStat.ino })
        : stats;
    }) as typeof fstatSync);
    const bindAlias = readCliUpgradePolicyFile(path, { laneWritableRoots: [lane] });
    expect(bindAlias.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(bindAlias.source).toBe("base");
    expect(bindAlias.notices).toHaveLength(1);
    expect(bindAlias.notices[0].rule).toBe(4);
    expect(bindAlias.notices[0].detail).toMatch(/lane-writable/i);

    vi.mocked(fstatSync).mockImplementation(defaultFstatSync);
    const missingRoot = readCliUpgradePolicyFile(path, { laneWritableRoots: [join(root, "missing-lane")] });
    expect(missingRoot.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(missingRoot.notices).toHaveLength(1);
    expect(missingRoot.notices[0].rule).toBe(4);
  });

  it("refuses filesystem root `/` owned by another UID through fstat", () => {
    const root = tempRoot();
    const path = writePolicy(root);
    for (const badUid of [4242, 65534]) {
      vi.mocked(fstatSync).mockImplementation(((fd: number) => {
        const stats = realFs.fstatSync(fd);
        return stats.dev === ROOT_STAT.dev && stats.ino === ROOT_STAT.ino ? withUid(stats, badUid) : stats;
      }) as typeof fstatSync);
      const read = readCliUpgradePolicyFile(path, { laneWritableRoots: [] });
      expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
      expect(read.source).toBe("base");
      expect(read.notices).toHaveLength(1);
      expect(read.notices[0].rule).toBe(1);
      expect(read.notices[0].detail).toContain(String(badUid));
    }
  });

  it("fails closed when /proc/self/fd is unavailable, even for a missing policy path", () => {
    const root = tempRoot();
    const path = writePolicy(root);
    vi.mocked(realpathSync).mockImplementation(((target: string) => {
      if (String(target).startsWith("/proc/self/fd/")) {
        throw Object.assign(new Error("ENOENT: no /proc/self/fd"), { code: "ENOENT" });
      }
      return realFs.realpathSync(target);
    }) as typeof realpathSync);

    for (const candidate of [path, join(root, "absent.json")]) {
      const read = readCliUpgradePolicyFile(candidate, { laneWritableRoots: [] });
      expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
      expect(read.notices).toHaveLength(1);
      expect(read.notices[0].rule).toBe(3);
      expect(read.notices[0].detail).toMatch(/\/proc\/self\/fd/i);
    }
  });

  it("gives the base policy and exactly one notice when closing the descriptor fails", () => {
    const root = tempRoot();
    const path = writePolicy(root);
    vi.mocked(closeSync).mockImplementationOnce(((fd: number) => {
      realFs.closeSync(fd);
      throw Object.assign(new Error("close dropped the descriptor"), { code: "EBADF" });
    }) as typeof closeSync);

    const read = readCliUpgradePolicyFile(path, { laneWritableRoots: [] });

    expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(read.source).toBe("base");
    expect(read.notices).toHaveLength(1);
    expect(read.notices[0].rule).toBe(3);
    expect(read.notices[0].detail).toMatch(/close/i);
  });
});

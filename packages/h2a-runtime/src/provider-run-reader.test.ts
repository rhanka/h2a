// Remote V6 increment 15b-1 · trusted provider run reader (RULING-15b, 15b-1 and native binding).
// Raw /proc files and links are substituted beneath frame/observe and the parent/child reads; the launch
// records and the qualification evidence are real 0600 files. The real parsers and joins run unchanged.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const vfs = vi.hoisted(() => ({ files: new Map<string, string>(), links: new Map<string, string>() }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  const virtual = (p: unknown): p is string => typeof p === "string" && (p.startsWith("/proc/") || /^\/(etc|var\/lib\/dbus)\/machine-id$/.test(p));
  const missing = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
  const readFileSync = (p: never, o?: never) => {
    if (!virtual(p)) return fs.readFileSync(p, o);
    const value = vfs.files.get(p);
    if (value === undefined) throw missing(p);
    return o ? value : Buffer.from(value);
  };
  const readlinkSync = (p: never, o?: never) => {
    if (!virtual(p)) return fs.readlinkSync(p, o);
    const value = vfs.links.get(p);
    if (value === undefined) throw missing(p);
    return value;
  };
  return { ...fs, readFileSync, readlinkSync };
});

const { providerLaunch, readPinnedProviderRuns } = await import("./provider-evidence.js");

const L = 4100, P = 4101, TTY = 34816, NS = "4026531836", NET = "4026531992";
const BOOT = "0f0e0d0c-0b0a-4908-8706-050403020100";
const PIN = "11111111-2222-4333-8444-555555555555", OTHER = "99999999-2222-4333-8444-555555555555";
const RUN = "h2a-fixture-run", BOUND = { id: RUN, generation: "gen-fixture", incarnation: "inc-fixture" };
const CLI = { applicationFacet: "cli" as const, foregroundProcessGroup: P };
const ORIGIN = ["H2A_JOB_ID", "REMOTE_JOB_ID", "H2A_SUBAGENT", "CLAUDE_CODE_CHILD_SESSION", "REMOTE_DELEGATE_DEPTH", "H2A_LANE_CONDUCTOR"];
const digest = (a: readonly string[]) => createHash("sha256").update(JSON.stringify(a)).digest("hex");
const stat = (pid: number, ppid: number, pgrp: number, birth: number) =>
  `${pid} (fixture) S ${ppid} ${pgrp} ${L} ${TTY} ${P} 0 0 0 0 0 0 0 0 0 20 0 1 0 ${birth} 0 0`;

let dir = "", root = "", cwd = "";
const saved: Record<string, string | undefined> = {};
const entry = (host: string) => join(dir, host);
const launches = () => join(root, "provider-launches");
const recordPath = () => join(launches(), readdirSync(launches())[0]!);

function live(host: string, args: readonly string[], birth = 600) {
  vfs.files.set("/etc/machine-id", "0123456789abcdef0123456789abcdef\n");
  vfs.files.set("/proc/sys/kernel/random/boot_id", `${BOOT}\n`);
  vfs.links.set("/proc/self/ns/pid", `pid:[${NS}]`).set("/proc/self/ns/net", `net:[${NET}]`);
  vfs.files.set(`/proc/${L}/stat`, stat(L, 1, L, 500)).set(`/proc/${L}/cmdline`, "bash\0-lc\0fixture\0")
    .set(`/proc/${L}/task/${L}/children`, `${P}\n`).set(`/proc/${P}/stat`, stat(P, L, P, birth))
    .set(`/proc/${P}/cmdline`, [entry(host), ...args].join("\0") + "\0");
  vfs.links.set(`/proc/${L}/exe`, "/usr/bin/bash").set(`/proc/${P}/exe`, entry(host)).set(`/proc/${P}/cwd`, cwd)
    .set(`/proc/${P}/ns/pid`, `pid:[${NS}]`).set(`/proc/${P}/ns/net`, `net:[${NET}]`);
}

type Native = { id: string; generation: string; incarnation: string } | null;
function launch(args: readonly string[], host = "claude", native: Native = BOUND, terminal: string | typeof CLI = CLI) {
  live(host, args);
  return providerLaunch(host, entry(host), args, cwd, RUN, "human", { PATH: dir })(L, terminal, native ?? undefined);
}

function qualify(host = "claude", mode = "--session-id", mutate: (file: string) => void = () => {}) {
  const build = createHash("sha256").update(readFileSync(entry(host))).digest("hex");
  mkdirSync(join(root, "provider-qualifications"), { recursive: true, mode: 0o700 });
  const file = join(root, "provider-qualifications", digest([host, mode, build]));
  writeFileSync(file, JSON.stringify({ host, mode, build, scope: "process-lifetime" }), { mode: 0o600 });
  mutate(file);
}

const none = { complete: true, runs: [] };
const refused = { complete: false, runs: [] };
const ARGS = ["--model", "fixture", "--session-id", PIN];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prr-"));
  cwd = realpathSync(dir);
  root = join(dir, "store");
  for (const host of ["claude", "codex"]) writeFileSync(entry(host), "\x7fELF fixture build\n", { mode: 0o700 });
  for (const key of [...ORIGIN, "H2A_ROOT"]) { saved[key] = process.env[key]; delete process.env[key]; }
  process.env.H2A_ROOT = root;
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  vfs.files.clear(); vfs.links.clear();
  rmSync(dir, { recursive: true, force: true });
});

describe("15b-1 trusted provider run reader", () => {
  test("a pinned native launch stores the pin and its binding in the owner's 0600 record and reads back afresh", () => {
    expect(launch(ARGS)?.pin).toBe(PIN);
    expect(readdirSync(launches())).toHaveLength(1);
    expect(statSync(recordPath()).mode & 0o777).toBe(0o600);
    qualify();
    const read = readPinnedProviderRuns(root);
    expect(read.complete).toBe(true);
    expect(read.runs.map(r => [r.pin, r.nativeId, r.generation, r.incarnation, r.leader, r.evidence.agentProcessIdentity.pid]))
      .toEqual([[PIN, RUN, "gen-fixture", "inc-fixture", L, P]]);
  });

  test("PID reuse: another process born under the recorded pid is not a run", () => {
    launch(ARGS); qualify();
    vfs.files.set(`/proc/${P}/stat`, stat(P, L, P, 999));
    expect(readPinnedProviderRuns(root)).toEqual(none);
  });

  test("an altered pin in the record refuses the scan", () => {
    launch(ARGS); qualify();
    const file = recordPath();
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pin: OTHER }), { mode: 0o600 });
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("changed live argv refuses the scan", () => {
    launch(ARGS); qualify();
    vfs.files.set(`/proc/${P}/cmdline`, [entry("claude"), "--model", "fixture", "--session-id", OTHER].join("\0") + "\0");
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("missing or unreadable qualification evidence yields no run", () => {
    launch(ARGS);
    expect(readPinnedProviderRuns(root)).toEqual(none);
    qualify("claude", "--session-id", file => chmodSync(file, 0o644));
    expect(readPinnedProviderRuns(root)).toEqual(none);
    qualify("claude", "--session-id", file => writeFileSync(file, "{not json"));
    expect(readPinnedProviderRuns(root)).toEqual(none);
  });

  test("a missing record is no run; an unreadable record or live cmdline refuses the scan", () => {
    launch(ARGS); qualify();
    const file = recordPath();
    chmodSync(file, 0o644);
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    chmodSync(file, 0o600);
    vfs.files.delete(`/proc/${P}/cmdline`);
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    rmSync(file);
    expect(readPinnedProviderRuns(root)).toEqual(none);
  });

  test("unpinned, resumed, tmux and unbound launches are never runs", () => {
    const cases: [readonly string[], Native, string | typeof CLI][] = [
      [["--model", "fixture"], BOUND, CLI],
      [[...ARGS, "--resume", OTHER], BOUND, CLI],
      [[...ARGS, "--session-id", OTHER], BOUND, CLI],
      [ARGS, BOUND, "%3"],
      [ARGS, { ...BOUND, id: "h2a-other-run" }, CLI],
      [ARGS, null, CLI],
    ];
    qualify();
    for (const [args, native, terminal] of cases) {
      rmSync(launches(), { recursive: true, force: true });
      expect(launch(args, "claude", native, terminal)).toBeDefined();
      expect(readPinnedProviderRuns(root)).toEqual(none);
    }
  });

  test("codex `resume <id>` is the codex pin; `resume --last` pins nothing", () => {
    expect(launch(["-m", "fixture", "resume", PIN], "codex")?.pin).toBe(PIN);
    qualify("codex", "resume");
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
    rmSync(launches(), { recursive: true, force: true });
    expect(launch(["resume", "--last", PIN], "codex")?.pin).toBeUndefined();
    expect(readPinnedProviderRuns(root)).toEqual(none);
  });
});

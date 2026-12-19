// Remote V6 increment 15b-1 · trusted provider run reader (RULING-15b, 15b-1 and native binding).
// Raw /proc files and links are substituted beneath frame/observe and the parent/child reads, and raw host
// replies from a fake host process beneath both native launch paths. The launch records are real 0600 files. Qualification is a
// source-gap in production; the fixtures substitute its module to model a qualified build.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const vfs = vi.hoisted(() => ({ files: new Map<string, string | Buffer>(), links: new Map<string, string>(), denied: new Set<string>(),
  qualified: new Set<string>(), hook: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  const virtual = (p: unknown): p is string => typeof p === "string" && (p.startsWith("/proc/") || /^\/(etc|var\/lib\/dbus)\/machine-id$/.test(p));
  const fail = (p: string, code = vfs.denied.has(p) ? "EACCES" : "ENOENT") => Object.assign(new Error(`${code}: ${p}`), { code });
  const readFileSync = (p: never, o?: never) => {
    if (!virtual(p)) return fs.readFileSync(p, o);
    vfs.hook?.(p);
    const value = vfs.denied.has(p) ? undefined : vfs.files.get(p);
    if (value === undefined) throw fail(p);
    return typeof value !== "string" ? (o ? value.toString(o) : value) : o ? value : Buffer.from(value);
  };
  const readlinkSync = (p: never, o?: never) => {
    if (!virtual(p)) return fs.readlinkSync(p, o);
    const value = vfs.links.get(p);
    if (value === undefined) throw fail(p);
    return value;
  };
  return { ...fs, readFileSync, readlinkSync };
});
vi.mock("./provider-qualification.js", () => ({
  qualifiedBuild: (host: string, mode: string, build: string) => vfs.qualified.has(JSON.stringify([host, mode, build])),
}));
// A fake native host in its own process writes raw protocol frames on a private socket. Both launch paths reach it
// through the real op transport and parser: the synchronous path in the op child, the single-shot path in-process.
// Each create reply echoes the --id the host received, then applies the test's field overrides from a file.
const FAKE_HOST = `
import { createServer } from "node:net"; import { appendFileSync, chmodSync, readFileSync } from "node:fs";
const [socket, overrides, seen] = process.argv.slice(1);
const result = (op, params) => op === "ping" ? { protocolVersion: 1, generation: "gen-native", hostPid: process.pid, launchFence: true }
  : op === "list" ? [] : op === "create" ? (appendFileSync(seen, params.id + "\\n"),
    Object.fromEntries(Object.entries({ id: params.id, generation: "gen-native", status: "running", exit: null, applicationIncarnation: "app-native", foregroundRevision: 1, ...JSON.parse(readFileSync(overrides, "utf8")) }).filter(e => e[1] !== null))) : null;
createServer(c => { let buf = ""; c.setEncoding("utf8").on("data", d => { buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0; buf = buf.slice(i + 1)) { const r = JSON.parse(buf.slice(0, i));
    c.write(JSON.stringify({ version: 1, id: r.id, ok: true, result: result(r.operation, r.params) }) + "\\n"); } }); })
  .listen(socket, () => chmodSync(socket, 0o600));
`;

const { providerLaunch, readPinnedProviderRuns, wellFormed } = await import("./provider-evidence.js");
const { readBootId, readMachineId } = await import("./proc-identity.js");
const { startNativeSession, startNativeSessionSingleShot } = await import("./native-host.js");

const L = 4100, P = 4101, Q = 4200, TTY = 34816, NS = "4026531836", NET = "4026531992";
const BOOT = "0f0e0d0c-0b0a-4908-8706-050403020100";
const PIN = "11111111-2222-4333-8444-555555555555", OTHER = "99999999-2222-4333-8444-555555555555";
const RUN = "h2a-fixture-run", BOUND = { id: RUN, generation: "gen-fixture", incarnation: "inc-fixture" };
const CLI = { applicationFacet: "cli" as const, foregroundProcessGroup: P };
const ORIGIN = ["H2A_JOB_ID", "REMOTE_JOB_ID", "H2A_SUBAGENT", "CLAUDE_CODE_CHILD_SESSION", "REMOTE_DELEGATE_DEPTH", "H2A_LANE_CONDUCTOR"];
const BUILD = "\x7fELF fixture build\n";
const digest = (a: readonly string[]) => createHash("sha256").update(JSON.stringify(a)).digest("hex");
const sha = (text: string) => createHash("sha256").update(Buffer.from(text)).digest("hex");
const stat = (pid: number, ppid: number, pgrp: number, birth: number) =>
  `${pid} (fixture) S ${ppid} ${pgrp} ${L} ${TTY} ${P} 0 0 0 0 0 0 0 0 0 20 0 1 0 ${birth} 0 0`;

let dir = "", root = "", cwd = "", birth = 600, births = 600;
const saved: Record<string, string | undefined> = {};
const children: ChildProcess[] = [];
const entry = (host: string) => join(dir, host);
const launches = () => join(root, "provider-launches");
const recordPath = () => join(launches(), readdirSync(launches())[0]!);
const cmdline = (argv: readonly string[]) => argv.join("\0") + "\0";
/** A sibling record is stored under the name the writer derives from its own frame, so only validation can refuse it. */
const nameOf = (p: { bootId?: unknown; pidNamespace?: unknown; pid?: unknown; startTime?: unknown }) =>
  digest([p.bootId, p.pidNamespace, String(p.pid), String(p.startTime)] as string[]);
let placed = "";
function put(record: { agentProcessIdentity: Record<string, unknown> }) {
  if (placed) rmSync(placed, { force: true });
  placed = join(launches(), nameOf(record.agentProcessIdentity));
  writeFileSync(placed, JSON.stringify(record), { mode: 0o600, flag: "wx" });
  return placed;
}

function live(host: string, args: readonly string[], interpreted = false) {
  vfs.files.set("/etc/machine-id", "0123456789abcdef0123456789abcdef\n");
  vfs.files.set("/proc/sys/kernel/random/boot_id", `${BOOT}\n`);
  vfs.links.set("/proc/self/ns/pid", `pid:[${NS}]`).set("/proc/self/ns/net", `net:[${NET}]`);
  const exe = interpreted ? realpathSync(process.execPath) : entry(host);
  vfs.files.set(`/proc/${L}/stat`, stat(L, 1, L, 500)).set(`/proc/${L}/cmdline`, "bash\0-lc\0fixture\0")
    .set(`/proc/${L}/task/${L}/children`, `${P} `).set(`/proc/${P}/stat`, stat(P, L, P, birth))
    .set(`/proc/${P}/cmdline`, cmdline([...(interpreted ? [exe] : []), entry(host), ...args]))
    .set(`/proc/${P}/exe`, interpreted ? "node runtime fixture" : readFileSync(exe, "latin1"));
  vfs.links.set(`/proc/${L}/exe`, "/usr/bin/bash").set(`/proc/${P}/exe`, exe).set(`/proc/${P}/cwd`, cwd)
    .set(`/proc/${P}/ns/pid`, `pid:[${NS}]`).set(`/proc/${P}/ns/net`, `net:[${NET}]`);
}

type Native = { id: string; generation: string; incarnation: string } | null;
function launch(args: readonly string[], host = "claude", native: Native = BOUND, terminal: string | typeof CLI = CLI) {
  live(host, args);
  return providerLaunch(host, entry(host), args, cwd, RUN, "human", { PATH: dir })(L, terminal, native ?? undefined);
}

/** A caller-writable declaration in the store, which never qualifies a build. */
function declare(host: string, mode: string, build: string) {
  mkdirSync(join(root, "provider-qualifications"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "provider-qualifications", digest([host, mode, build])),
    JSON.stringify({ host, mode, build, scope: "process-lifetime" }), { mode: 0o600 });
}
/** Models a qualified build through the substituted qualification module. */
function qualify(host = "claude", mode = "--session-id", build = sha(BUILD)) {
  vfs.qualified.add(JSON.stringify([host, mode, build]));
}

const none = { complete: true, runs: [] };
const refused = { complete: false, runs: [] };
const ARGS = ["--session-id", PIN, "--model", "fixture"];
const runRow = (r: { pin: string; nativeId: string; generation: string; incarnation: string; leader: number; evidence: { agentProcessIdentity: { pid: number } } }) =>
  [r.pin, r.nativeId, r.generation, r.incarnation, r.leader, r.evidence.agentProcessIdentity.pid];
/** A second record for another pid, beside the valid one; only the prefilter sees it before refusal. */
function sibling() {
  const record = JSON.parse(readFileSync(recordPath(), "utf8"));
  put({ ...record, agentProcessIdentity: { ...record.agentProcessIdentity, pid: Q } });
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "prr-")));
  placed = "";
  cwd = dir;
  birth = births += 10;
  root = join(dir, "store");
  for (const host of ["claude", "codex"]) writeFileSync(entry(host), BUILD, { mode: 0o700 });
  for (const key of [...ORIGIN, "H2A_ROOT"]) { saved[key] = process.env[key]; delete process.env[key]; }
  process.env.H2A_ROOT = root;
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  vfs.files.clear(); vfs.links.clear(); vfs.denied.clear(); vfs.qualified.clear(); vfs.hook = undefined;
  vi.unstubAllEnvs();
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

describe("15b-1 trusted provider run reader", () => {
  test("a pinned native launch stores the pin and its binding in the owner's 0600 record; each scan reads it back afresh", () => {
    expect(launch(ARGS)?.pin).toBe(PIN);
    expect(readdirSync(launches())).toHaveLength(1);
    expect(statSync(recordPath()).mode & 0o777).toBe(0o600);
    qualify();
    const read = readPinnedProviderRuns(root);
    expect(read.complete).toBe(true);
    expect(read.runs.map(runRow)).toEqual([[PIN, RUN, "gen-fixture", "inc-fixture", L, P]]);
    vfs.files.delete(`/proc/${P}/stat`);
    expect(readPinnedProviderRuns(root)).toEqual(none);
  });

  test("PID reuse: another process born under the recorded pid is not a run", () => {
    launch(ARGS); qualify();
    vfs.files.set(`/proc/${P}/stat`, stat(P, L, P, birth + 5));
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
    vfs.files.set(`/proc/${P}/cmdline`, cmdline([entry("claude"), "--session-id", OTHER, "--model", "fixture"]));
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("an argv change between observation and the final read that keeps the pin refuses the scan", () => {
    launch(ARGS); qualify();
    const path = `/proc/${P}/cmdline`;
    let reads = 0;
    vfs.hook = p => { if (p === path && ++reads === 2) vfs.files.set(path, cmdline([entry("claude"), "--session-id", PIN, "--model", "other"])); };
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    expect(reads).toBeGreaterThanOrEqual(2);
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

  test("codex `resume <id>` in the subcommand position is the codex pin; `resume --last` pins nothing", () => {
    expect(launch(["resume", PIN, "-m", "fixture"], "codex")?.pin).toBe(PIN);
    qualify("codex", "resume");
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
    rmSync(launches(), { recursive: true, force: true });
    expect(launch(["resume", "--last", PIN], "codex")?.pin).toBeUndefined();
    expect(readPinnedProviderRuns(root)).toEqual(none);
  });
});

describe("15b-1 review fixes", () => {
  test("claude: a session id after end-of-options, as an option value or after other options pins nothing", () => {
    qualify();
    for (const args of [["--", "--session-id", PIN], ["--add-dir", PIN, "--", "--session-id"], ["--append-system-prompt", "--session-id", PIN], ["--model", "fixture", "--session-id", PIN],
      ["--session-id", PIN, "-c"], ["--session-id", PIN, "--session-id=" + OTHER]]) {
      rmSync(launches(), { recursive: true, force: true });
      expect(launch(args)?.pin, args.join(" ")).toBeUndefined();
      expect(readPinnedProviderRuns(root)).toEqual(none);
    }
    rmSync(launches(), { recursive: true, force: true });
    expect(launch(["--session-id", PIN, "--", "--resume"])?.pin).toBe(PIN);
  });

  test("codex: `resume` after end-of-options, as an option value or outside the subcommand position pins nothing", () => {
    qualify("codex", "resume");
    for (const args of [["--", "resume", PIN], ["-m", "resume", PIN], ["-c", "x", "resume", PIN], ["resume", PIN, "--last"]]) {
      rmSync(launches(), { recursive: true, force: true });
      expect(launch(args, "codex")?.pin, args.join(" ")).toBeUndefined();
      expect(readPinnedProviderRuns(root)).toEqual(none);
    }
  });

  test("an unsearchable store refuses the scan instead of reading as absent", () => {
    if (process.getuid?.() === 0) return;
    launch(ARGS); qualify();
    chmodSync(root, 0o000);
    try { expect(readPinnedProviderRuns(root)).toEqual(refused); } finally { chmodSync(root, 0o700); }
  });

  test("missing boot or pid-namespace evidence refuses the scan", () => {
    launch(ARGS); qualify();
    vfs.files.delete("/proc/sys/kernel/random/boot_id");
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    vfs.files.set("/proc/sys/kernel/random/boot_id", `${BOOT}\n`);
    vfs.links.delete("/proc/self/ns/pid");
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("beside a valid run, an unreadable or malformed provider stat refuses the scan; an absent one is no run", () => {
    launch(ARGS); qualify(); sibling();
    expect(readPinnedProviderRuns(root).runs.map(runRow)).toEqual([[PIN, RUN, "gen-fixture", "inc-fixture", L, P]]);
    vfs.files.set(`/proc/${Q}/stat`, "4200 (fixture");
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    vfs.denied.add(`/proc/${Q}/stat`);
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("a FIFO among the records is refused promptly, without blocking on open", () => {
    launch(ARGS); qualify();
    const fifo = join(launches(), "f".repeat(64));
    execFileSync("mkfifo", ["-m", "600", fifo]);
    // Bounded: a blocking open is released by this writer after two seconds.
    children.push(spawn("timeout", ["5", "sh", "-c", 'sleep 2; : > "$0"', fifo], { stdio: "ignore" }));
    const started = performance.now();
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a caller-writable declaration in the store qualifies nothing", () => {
    launch(ARGS);
    declare("claude", "--session-id", sha(BUILD));
    expect(readPinnedProviderRuns(root)).toEqual(none);
  });

  test("the running build qualifies, not the installed entry; an unreadable running build refuses the scan", () => {
    launch(ARGS);
    writeFileSync(entry("claude"), "\x7fELF fixture build v2\n");
    qualify("claude", "--session-id", sha("\x7fELF fixture build v2\n"));
    expect(readPinnedProviderRuns(root)).toEqual(none);
    qualify();
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
    vfs.denied.add(`/proc/${P}/exe`);
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("an interpreted provider whose script changed after launch is never qualified", () => {
    const script = "#!/usr/bin/env node\n// fixture provider\n";
    writeFileSync(entry("claude"), script);
    live("claude", ARGS, true);
    expect(providerLaunch("claude", entry("claude"), ARGS, cwd, RUN, "human", { PATH: dir })(L, CLI, BOUND)?.pin).toBe(PIN);
    writeFileSync(entry("claude"), script + "// changed\n");
    qualify("claude", "--session-id", sha(script + "// changed\n"));
    qualify("claude", "--session-id", sha(script));
    qualify("claude", "--session-id", sha("node runtime fixture"));
    expect(readPinnedProviderRuns(root)).toEqual(none);
  });

  // One launch per test: the sync path bootstraps two cold Node `op` children per
  // launch (probe + create, ~200 ms each on Node 22), so eight launches in one
  // test overran the 5 s budget on loaded Node 22 runners.
  const replies: Array<[string, Record<string, unknown>]> = [["a well-formed reply", {}], ["another id", { id: "h2a-other-run" }],
    ["a numeric incarnation", { incarnation: 7 }], ["an empty incarnation", { incarnation: "" }], ["a numeric generation", { generation: 7 }],
    ["an empty generation", { generation: "" }], ["a null generation", { generation: null }], ["no incarnation", { incarnation: undefined }]];
  describe.each(["startNativeSession", "startNativeSessionSingleShot"])("%s binds the raw host reply to the --id it sent; malformed reply fields bind nothing", path => {
    test.each(replies)("%s", async (_label, fields) => {
      for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "REMOTE_CLI_CONFIG_HOME"]) vi.stubEnv(key, dir);
      const hostDir = join(dir, "h"), socket = join(hostDir, "fake.sock"), overrides = join(dir, "reply.json"), seen = join(dir, "seen");
      mkdirSync(hostDir, { mode: 0o700 });
      writeFileSync(overrides, JSON.stringify({ incarnation: "inc-native", pid: L, ...CLI, ...fields })); writeFileSync(seen, "");
      children.push(spawn(process.execPath, ["--input-type=module", "-e", FAKE_HOST, socket, overrides, seen], { stdio: "ignore" }));
      for (let i = 0; i < 100 && !existsSync(socket); i++) await new Promise(r => setTimeout(r, 20));
      vi.stubEnv("H2A_NATIVE_SOCKET", socket);
      const name = "h2a-native-fixture";
      qualify(); live("claude", ARGS);
      await (path === "startNativeSession" ? startNativeSession : startNativeSessionSingleShot)("claude", entry("claude"), cwd, ARGS, "native-fixture", { sessionClass: "human" });
      expect(readdirSync(launches())).toHaveLength(1);
      expect(readFileSync(seen, "utf8")).toBe(`${name}\n`);
      const scan = readPinnedProviderRuns(root);
      if (Object.keys(fields).length) expect(scan).toEqual(none);
      else expect(scan.runs.map(runRow)).toEqual([[PIN, name, "gen-native", "inc-native", L, P]]);
    });
  });
});

describe("15b-1 review fix 2", () => {
  test("same birth, replaced image: an execve that keeps PID, birth, path and argv is read afresh and not qualified", () => {
    launch(ARGS); qualify();
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
    vfs.files.set(`/proc/${P}/exe`, "\x7fELF replaced image\n");
    expect(readPinnedProviderRuns(root)).toEqual(none);
  });

  test("same birth, running image denied after a qualified scan refuses the scan", () => {
    launch(ARGS); qualify();
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
    vfs.denied.add(`/proc/${P}/exe`);
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("a program token change on the final cmdline read refuses the scan even with the same arguments", () => {
    launch(ARGS); qualify();
    const path = `/proc/${P}/cmdline`;
    let reads = 0;
    vfs.hook = p => { if (p === path && ++reads === 2) vfs.files.set(path, cmdline(["/usr/bin/other", ...ARGS])); };
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    expect(reads).toBeGreaterThanOrEqual(2);
  });

  test("a record added after a successful scan is enumerated; malformed record frame evidence beside a valid run refuses", () => {
    launch(ARGS); qualify();
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
    const record = JSON.parse(readFileSync(recordPath(), "utf8")), { bootId: _drop, ...frame } = record.agentProcessIdentity;
    for (const identity of [frame, { ...frame, bootId: "not-a-boot" }, { ...frame, pid: "4200" }, { ...frame, startTime: -1 }]) {
      put({ ...record, agentProcessIdentity: identity });
      expect(readPinnedProviderRuns(root), JSON.stringify(identity)).toEqual(refused);
    }
  });

  test("a malformed live boot id refuses the scan instead of reading every record as another boot", () => {
    launch(ARGS); qualify();
    vfs.files.set("/proc/sys/kernel/random/boot_id", "not-a-boot\n");
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("a non-string generation or incarnation in a record refuses the scan", () => {
    launch(ARGS); qualify();
    const file = recordPath(), record = JSON.parse(readFileSync(file, "utf8"));
    for (const fields of [{ generation: 7 }, { incarnation: true }]) {
      writeFileSync(file, JSON.stringify({ ...record, ...fields }), { mode: 0o600 });
      expect(readPinnedProviderRuns(root)).toEqual(refused);
    }
  });
});

describe("15b-1 final ruling", () => {
  const rewrite = (fields: Record<string, unknown>, drop?: string) => {
    const file = recordPath(), record = { ...JSON.parse(readFileSync(file, "utf8")), ...fields };
    if (drop) delete record[drop];
    writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  };

  test("beside a valid run, a malformed live namespace link refuses the scan instead of reading its digits", () => {
    launch(ARGS); qualify(); sibling();
    for (const [link, value] of [["/proc/self/ns/pid", `garbage:[${NS}]`], ["/proc/self/ns/net", `garbage:[${NET}]`], ["/proc/self/ns/pid", "pid:[0]"]]) {
      live("claude", ARGS); vfs.links.set(link!, value!);
      expect(readPinnedProviderRuns(root), value).toEqual(refused);
    }
  });

  test("beside a valid run, array or malformed recorded namespaces refuse the scan", () => {
    launch(ARGS); qualify();
    const record = JSON.parse(readFileSync(recordPath(), "utf8")), frame = { ...record.agentProcessIdentity, pid: Q };
    for (const identity of [{ ...frame, pidNamespace: [NS] }, { ...frame, nsNet: [NET] }, { ...frame, nsNet: "net" }, { ...frame, pidNamespace: 4026531836 }]) {
      put({ ...record, agentProcessIdentity: identity });
      expect(readPinnedProviderRuns(root), JSON.stringify(identity)).toEqual(refused);
    }
  });

  test("beside a valid run, a zero live birth refuses the scan instead of reading as another process", () => {
    launch(ARGS); qualify(); sibling();
    vfs.files.set(`/proc/${Q}/stat`, stat(Q, L, Q, 0));
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("a missing or unknown origin, a blank pin or a half binding refuses the scan instead of skipping it", () => {
    launch(ARGS); qualify();
    const bytes = readFileSync(recordPath(), "utf8");
    for (const [fields, drop] of [[{}, "origin"], [{ origin: ["UNKNOWN"] }], [{ origin: "[]" }], [{ pin: "" }], [{ pin: [PIN] }], [{}, "incarnation"]] as const) {
      writeFileSync(recordPath(), bytes, { mode: 0o600 });
      rewrite(fields, drop);
      expect(readPinnedProviderRuns(root), JSON.stringify([fields, drop])).toEqual(refused);
    }
  });

  test("a record with mode 0700 refuses the scan", () => {
    launch(ARGS); qualify();
    chmodSync(recordPath(), 0o700);
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("a same-basename program path change refuses the scan, at observation and on the final read", () => {
    launch(ARGS); qualify();
    const path = `/proc/${P}/cmdline`, moved = cmdline([join(dir, "elsewhere", "claude"), ...ARGS]), original = vfs.files.get(path)!;
    vfs.files.set(path, moved);
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    vfs.files.set(path, original);
    let reads = 0;
    vfs.hook = p => { if (p === path && ++reads === 2) vfs.files.set(path, moved); };
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    expect(reads).toBeGreaterThanOrEqual(2);
  });

  test("a same-path image replacement during the scan refuses it", () => {
    launch(ARGS); qualify();
    const path = `/proc/${P}/exe`;
    let reads = 0;
    vfs.hook = p => { if (p === path && ++reads === 2) vfs.files.set(path, "\x7fELF replaced image\n"); };
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    expect(reads).toBe(2);
  });
});

describe("15b-1 final ruling fix 2", () => {
  test("beside a valid run, a pinned record without its argv digest or with a malformed birth refuses the scan", () => {
    launch(ARGS); qualify();
    const record = JSON.parse(readFileSync(recordPath(), "utf8")), { argv: _drop, ...noArgv } = record, frame = { ...record.agentProcessIdentity, pid: Q };
    for (const row of [noArgv, { ...record, leaderBirth: "0" }, { ...record, parentBirth: "abc" }, { ...record, leaderBirth: 500 },
      { ...record, parentBirth: "0500" }, { ...record, leaderBirth: "99999999999999999999" }]) {
      put({ ...row, agentProcessIdentity: frame });
      expect(readPinnedProviderRuns(root), JSON.stringify(row)).toEqual(refused);
    }
  });

  test("a zero live birth for the PTY leader, also the provider's parent, writes no launch record", () => {
    live("claude", ARGS);
    vfs.files.set(`/proc/${L}/stat`, stat(L, 1, L, 0));
    expect(providerLaunch("claude", entry("claude"), ARGS, cwd, RUN, "human", { PATH: dir })(L, CLI, BOUND)).toBeUndefined();
    expect(existsSync(launches())).toBe(false);
  });

  test("a changed argv byte that decodes to the same text refuses the scan", () => {
    live("claude", ARGS);
    const path = `/proc/${P}/cmdline`, bytes = (b: string) => Buffer.from(cmdline([`/fixture${b}/claude`, ...ARGS]), "latin1");
    vfs.files.set(path, bytes("\xff"));
    expect(providerLaunch("claude", entry("claude"), ARGS, cwd, RUN, "human", { PATH: dir })(L, CLI, BOUND)?.pin).toBe(PIN);
    qualify();
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
    vfs.files.set(path, bytes("\xfe"));
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("claude: a leading --session-id followed by the --from-pr session picker pins nothing", () => {
    qualify();
    expect(launch([...ARGS, "--from-pr", "123"])?.pin).toBeUndefined();
    expect(readPinnedProviderRuns(root)).toEqual(none);
  });
});

describe("15b-1 final ruling fix 3 (exhaustive validation sweep)", () => {
  const raw = (pid: number, tail: string) => `${pid} (fix) ture) ${tail}`;
  const ok = (ppid: number, pgrp: number, birth: string | number) => `S ${ppid} ${pgrp} ${L} ${TTY} ${P} 0 0 0 0 0 0 0 0 0 20 0 1 0 ${birth} 0 0`;

  test("beside a valid run, every malformed record field refuses the scan instead of skipping the absent record", () => {
    launch(ARGS); qualify();
    const record = JSON.parse(readFileSync(recordPath(), "utf8")), frame = { ...record.agentProcessIdentity, pid: Q };
    const rows: [string, Record<string, unknown>, Record<string, unknown>?][] = [
      ["invocation", { invocation: "not-a-sha256" }], ["invocation upper", { invocation: record.invocation.toUpperCase() }],
      ["machineId", {}, { machineId: "invalid" }], ["machineId upper", {}, { machineId: "0123456789ABCDEF0123456789ABCDEF" }],
      ["entry", { entry: "claude" }], ["cwd", { cwd: "relative" }], ["exe", { exe: "" }], ["run", { run: "" }], ["host", { host: "unknown" }],
      ["launchId", { launchId: "not-a-uuid" }], ["sessionClass", { sessionClass: "other" }], ["origin order", { origin: ["REMOTE_JOB_ID", "H2A_JOB_ID"] }],
      ["origin dup", { origin: ["H2A_JOB_ID", "H2A_JOB_ID"] }], ["argv", { argv: record.argv.toUpperCase() }], ["tty", { tty: String(TTY) }],
      ["group", { group: 0 }], ["leader", { leader: "4100" }], ["parent", { parent: -1 }], ["pane", { pane: "%x" }], ["unknown key", { extra: 1 }],
      ["frame key", {}, { extra: 1 }], ["startTime", {}, { startTime: "600" }],
    ];
    for (const [label, fields, identity] of rows) {
      put({ ...record, ...fields, agentProcessIdentity: { ...frame, ...identity } });
      expect(readPinnedProviderRuns(root), label).toEqual(refused);
    }
    rmSync(placed);
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
  });

  test("beside a valid run, a record whose file name is not a writer digest refuses the scan", () => {
    launch(ARGS); qualify(); sibling();
    writeFileSync(join(launches(), "sibling"), readFileSync(placed), { mode: 0o600 });
    rmSync(placed);
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("raw provider and leader stat tokens are validated before comparison", () => {
    launch(ARGS); qualify();
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
    const pb = String(birth), lines: [number, string][] = [
      [P, raw(P, ok(L, P, pb)).replace(`S ${L} `, `S 0x${L.toString(16)} `)], [P, raw(P, ok(L, P, pb).replace(/^S/, "INVALID"))],
      [P, `0x${P.toString(16)} (fixture) ${ok(L, P, pb)}`], [P, raw(P, ok(L, P, pb).replace(` ${L} ${TTY}`, ` +${L} ${TTY}`))],
      [P, raw(P, ok(L, P, pb).replace(` ${TTY} `, ` 0x${TTY.toString(16)} `))], [P, raw(P, ok(L, P, pb).replace(` ${P} 0 `, ` 0x${P.toString(16)} 0 `))],
      [P, raw(P, ok(L, P, "0" + pb))], [P, raw(P, ok(L, P, pb).replace(` ${P} `, ` 1e3 `))], [P, raw(P, "S")],
      [L, raw(L, ok(1, L, 500).replace(/^S/, "?"))], [L, raw(L, ok(1, L, 500).replace(` ${TTY} `, ` 34816.0 `))], [L, raw(L, ok(1, L, "5e2"))],
    ];
    for (const [pid, line] of lines) {
      live("claude", ARGS); vfs.files.set(`/proc/${pid}/stat`, line);
      expect(readPinnedProviderRuns(root), line).toEqual(refused);
    }
    live("claude", ARGS); vfs.files.set(`/proc/${P}/stat`, raw(P, ok(L, P, pb)));
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
  });

  test("a malformed children list, an unterminated cmdline or a malformed live machine id refuses the scan", () => {
    launch(ARGS); qualify();
    for (const kids of [`0x${P.toString(16)} `, `${P}\n`, `0${P} `, `${P}`]) {
      live("claude", ARGS); vfs.files.set(`/proc/${L}/task/${L}/children`, kids);
      expect(readPinnedProviderRuns(root), JSON.stringify(kids)).toEqual(refused);
    }
    live("claude", ARGS); vfs.files.set(`/proc/${P}/cmdline`, cmdline([entry("claude"), ...ARGS]).slice(0, -1));
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    live("claude", ARGS); vfs.files.set("/etc/machine-id", "INVALID\n");
    expect(readPinnedProviderRuns(root)).toEqual(refused);
  });

  test("a distinct provider parent with a malformed birth beside a valid leader writes no launch record", () => {
    const M = 4150;
    for (const parentBirth of ["0", "0700", "0x2bc"]) {
      live("claude", ARGS);
      vfs.files.set(`/proc/${L}/task/${L}/children`, `${M} `).set(`/proc/${M}/stat`, raw(M, ok(L, M, parentBirth)))
        .set(`/proc/${M}/cmdline`, "bash\0-c\0fixture\0").set(`/proc/${M}/task/${M}/children`, `${P} `).set(`/proc/${P}/stat`, stat(P, M, P, birth));
      vfs.links.set(`/proc/${M}/exe`, "/usr/bin/bash").set(`/proc/${M}/cwd`, cwd);
      expect(providerLaunch("claude", entry("claude"), ARGS, cwd, RUN, "human", { PATH: dir })(L, CLI, BOUND), parentBirth).toBeUndefined();
      expect(existsSync(launches())).toBe(false);
    }
    live("claude", ARGS);
    vfs.files.set(`/proc/${L}/task/${L}/children`, `${M} `).set(`/proc/${M}/stat`, raw(M, ok(L, M, 700)))
      .set(`/proc/${M}/cmdline`, "bash\0-c\0fixture\0").set(`/proc/${M}/task/${M}/children`, `${P} `).set(`/proc/${P}/stat`, stat(P, M, P, birth));
    vfs.links.set(`/proc/${M}/exe`, "/usr/bin/bash").set(`/proc/${M}/cwd`, cwd);
    expect(providerLaunch("claude", entry("claude"), ARGS, cwd, RUN, "human", { PATH: dir })(L, CLI, BOUND)?.parent).toBe(M);
  });

  test("the writer never stores a record the reader would refuse", () => {
    live("claude", ARGS);
    expect(providerLaunch("claude", entry("claude"), ARGS, cwd, RUN, "other", { PATH: dir })(L, CLI, BOUND)).toBeUndefined();
    expect(providerLaunch("claude", entry("claude"), ARGS, cwd, "", "human", { PATH: dir })(L, CLI, BOUND)).toBeUndefined();
    expect(existsSync(launches())).toBe(false);
  });
});

describe("15b-1 final ruling fix 4 (shared validators)", () => {
  const M = 4150, OTHER_BOOT = "1f1e1d1c-1b1a-4918-9716-151413121110";
  const raw = (pid: number, tail: string) => `${pid} (fix) ture) ${tail}`;
  const ok = (ppid: number, pgrp: number, birth: string | number) => `S ${ppid} ${pgrp} ${L} ${TTY} ${P} 0 0 0 0 0 0 0 0 0 20 0 1 0 ${birth} 0 0`;
  const stored = () => JSON.parse(readFileSync(recordPath(), "utf8"));

  test("beside a valid run, an all-zero machine id in a writer-named record refuses the scan, as the writer's machine-id reader does", () => {
    launch(ARGS); qualify();
    const record = stored();
    put({ ...record, agentProcessIdentity: { ...record.agentProcessIdentity, pid: Q, machineId: "0".repeat(32) } });
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    vfs.files.set("/etc/machine-id", `${"0".repeat(32)}\n`);
    expect(readMachineId()).toBeUndefined();
  });

  test("beside a valid run, a valid record under another digest-shaped name refuses the scan before its absence is read", () => {
    launch(ARGS); qualify();
    const record = stored(), sib = { ...record, agentProcessIdentity: { ...record.agentProcessIdentity, pid: Q } };
    writeFileSync(join(launches(), "a".repeat(64)), JSON.stringify(sib), { mode: 0o600 });
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    rmSync(join(launches(), "a".repeat(64)));
    put(sib);
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
  });

  test("beside a valid run, the provider stat sample that decides absence is the one parsed and validated", () => {
    launch(ARGS); qualify(); sibling();
    const path = `/proc/${Q}/stat`;
    vfs.files.set(path, `${Q} (fixture`);
    let reads = 0;
    vfs.hook = p => { if (p === path && ++reads === 2) vfs.files.set(path, stat(Q, L, Q, 999)); };
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    vfs.hook = undefined;
    vfs.files.set(path, stat(Q, L, Q, 999).replace("(fixture)", "fixture)"));
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    vfs.files.set(path, stat(Q, L, Q, 999));
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
  });

  test("a padded, unterminated or doubly terminated kernel boot id refuses the scan instead of reading as another boot", () => {
    launch(ARGS); qualify();
    for (const boot of [` ${OTHER_BOOT}\n`, BOOT, `${BOOT}\n\n`, `${BOOT} \n`]) {
      live("claude", ARGS); vfs.files.set("/proc/sys/kernel/random/boot_id", boot);
      expect(readPinnedProviderRuns(root), JSON.stringify(boot)).toEqual(refused);
    }
    live("claude", ARGS);
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
  });

  test("a relative executable link on the PTY leader or a zero birth on a noncandidate descendant refuses the scan", () => {
    launch(ARGS); qualify();
    live("claude", ARGS); vfs.links.set(`/proc/${L}/exe`, "bash");
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    for (const [b, expected] of [[0, refused], [700, undefined]] as const) {
      live("claude", ARGS);
      vfs.files.set(`/proc/${L}/task/${L}/children`, `${P} ${M} `).set(`/proc/${M}/stat`, raw(M, ok(L, M, b)))
        .set(`/proc/${M}/cmdline`, "bash\0-c\0fixture\0").set(`/proc/${M}/task/${M}/children`, "");
      vfs.links.set(`/proc/${M}/exe`, "/usr/bin/bash").set(`/proc/${M}/cwd`, cwd);
      if (expected) expect(readPinnedProviderRuns(root), String(b)).toEqual(expected);
      else expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
    }
  });

  test("a foreground group change visible only on the final provider stat read refuses the scan", () => {
    launch(ARGS); qualify();
    const path = `/proc/${P}/stat`;
    let total = 0;
    vfs.hook = p => { if (p === path) total++; };
    expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
    let reads = 0;
    vfs.hook = p => { if (p === path && ++reads === total) vfs.files.set(path, stat(P, L, P, birth).replace(` ${TTY} ${P} `, ` ${TTY} ${Q} `)); };
    expect(readPinnedProviderRuns(root)).toEqual(refused);
    expect(reads).toBe(total);
  });

  // Final provider stat read: each of the four frame fields changed alone on that read refuses; the unchanged control still qualifies.
  const final = { parent: [L, Q], processGroup: [P, Q], session: [L, Q], tty: [TTY, TTY + 1] } as const;
  for (const field of Object.keys(final) as (keyof typeof final)[]) {
    test(`a ${field} change visible only on the final provider stat read refuses the scan`, () => {
      launch(ARGS); qualify();
      const path = `/proc/${P}/stat`, v = (k: keyof typeof final) => final[k][k === field ? 1 : 0];
      let total = 0;
      vfs.hook = p => { if (p === path) total++; };
      expect(readPinnedProviderRuns(root).runs.map(r => r.pin)).toEqual([PIN]);
      let reads = 0;
      vfs.hook = p => { if (p === path && ++reads === total) vfs.files.set(path,
        `${P} (fixture) S ${v("parent")} ${v("processGroup")} ${v("session")} ${v("tty")} ${P} 0 0 0 0 0 0 0 0 0 20 0 1 0 ${birth} 0 0`); };
      expect(readPinnedProviderRuns(root)).toEqual(refused);
      expect(reads).toBe(total);
    });
  }

  test("differential: for every field, the writer's acceptance function and the reader refuse exactly the same values", () => {
    launch(ARGS); qualify();
    const record = stored(), frame = { ...record.agentProcessIdentity, pid: Q };
    const fields: [string, unknown[]][] = [
      ["invocation", [record.invocation, "not-a-sha256", record.invocation.toUpperCase(), 7]], ["entry", [record.entry, "claude", "", 1]],
      ["cwd", [record.cwd, "relative", "/a\0b"]], ["exe", [record.exe, "", "claude"]], ["run", [RUN, "", 1]],
      ["host", ["claude", "codex", "unknown"]], ["launchId", [record.launchId, "not-a-uuid", record.launchId.toUpperCase()]],
      ["sessionClass", ["human", "background", "other"]], ["pane", [undefined, "%1", "%x", 1]],
      ["origin", [[], ["H2A_JOB_ID"], ["REMOTE_JOB_ID", "H2A_JOB_ID"], ["H2A_JOB_ID", "H2A_JOB_ID"], ["UNKNOWN"], "[]", undefined]],
      ["pin", [PIN, OTHER, "", [PIN], undefined]], ["argv", [record.argv, record.argv.toUpperCase(), undefined]],
      ["generation", ["gen-fixture", "", 7, undefined]], ["incarnation", ["inc-fixture", "", true, undefined]],
      ["leader", [L, "4100", 0, -1, 1.5]], ["group", [P, 0, "4101"]], ["parent", [L, -1, 2 ** 53]], ["tty", [TTY, String(TTY), 0]],
      ["leaderBirth", ["500", "0", "0500", 500, "99999999999999999999", "5e2"]], ["parentBirth", ["500", "abc", "0x1f4"]], ["extra", [undefined, 1]],
    ];
    const ids: [string, unknown[]][] = [
      ["machineId", [frame.machineId, "0".repeat(32), "0123456789ABCDEF0123456789ABCDEF", "invalid", ` ${frame.machineId}`]],
      ["bootId", [BOOT, OTHER_BOOT, BOOT.toUpperCase(), "not-a-boot", ` ${BOOT}`, undefined]],
      ["pidNamespace", [NS, "0", [NS], 4026531836, "net"]], ["nsNet", [NET, "x", [NET]]], ["startTime", [600, "600", 0, -1]], ["pid", [Q, "4200", 0]],
      ["extra", [undefined, 1]],
    ];
    const rows = [...fields.flatMap(([k, vs]) => vs.map(v => [`${k}=${JSON.stringify(v)}`, { ...record, [k]: v, agentProcessIdentity: frame }] as const)),
      ...ids.flatMap(([k, vs]) => vs.map(v => [`id.${k}=${JSON.stringify(v)}`, { ...record, agentProcessIdentity: { ...frame, [k]: v } }] as const))];
    let accepted = 0, refusedRows = 0;
    for (const [label, value] of rows) {
      const row = JSON.parse(JSON.stringify(value)), writer = wellFormed(row, row.agentProcessIdentity);
      put(row);
      const reader = readPinnedProviderRuns(root);
      expect(reader.complete, label).toBe(writer);
      if (writer) { accepted++; expect(reader.runs.map(r => r.pin), label).toEqual([PIN]); } else { refusedRows++; expect(reader, label).toEqual(refused); }
    }
    expect(accepted).toBeGreaterThan(20); expect(refusedRows).toBeGreaterThan(40);
    // The live machine-id and boot readers the writer's frame uses accept a value exactly when the record validator does.
    for (const [path, read, key] of [["/etc/machine-id", readMachineId, "machineId"], ["/proc/sys/kernel/random/boot_id", readBootId, "bootId"]] as const) {
      for (const v of ids.find(([k]) => k === key)![1].filter((v): v is string => typeof v === "string")) {
        vfs.files.set(path, `${v}\n`);
        expect(read() === v, `${key} ${v}`).toBe(wellFormed(record, { ...record.agentProcessIdentity, [key]: v }));
      }
    }
    // The real writer refuses to store exactly what the reader would refuse, here for the caller-supplied run and class.
    for (const [run, sessionClass] of [[RUN, "background"], ["", "human"], [RUN, "other"]] as const) {
      process.env.H2A_ROOT = join(dir, `w-${sessionClass}-${run.length}`);
      live("claude", ARGS);
      const out = providerLaunch("claude", entry("claude"), ARGS, cwd, run, sessionClass, { PATH: dir })(L, CLI, BOUND);
      expect(out !== undefined, `${run}/${sessionClass}`).toBe(wellFormed({ ...record, run, sessionClass }, record.agentProcessIdentity));
    }
  });
});

import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { readPtyProcess } from "./proc-cpu.js";
import { isMachineId, isWellFormedBootId, readProcessFrame } from "./proc-identity.js";
import { qualifiedBuild } from "./provider-qualification.js";
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex"), digest = (args: readonly string[]) => sha(JSON.stringify(args));
const NS = /^[1-9]\d*$/, is = (re: RegExp, v: unknown): v is string => typeof v === "string" && re.test(v), fail = (): never => { throw Error("malformed evidence"); };
// A birth tick is a positive safe integer recorded as its canonical decimal string; a count, a positive safe integer.
const tick = (v: unknown): v is string => is(NS, v) && Number.isSafeInteger(+v), count = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0;
// Exact writer formats: SHA-256 lowercase hex, machine and boot ids as their own readers accept them, absolute paths, known hosts.
const HEX = /^[0-9a-f]{64}$/, abs = (v: unknown): v is string => typeof v === "string" && v.startsWith("/") && !v.includes("\0");
const HOSTS = ["claude", "muse", "codex", "agy", "vibe", "gemini", "opencode"], KEYS = ("leader entry invocation cwd run host launchId sessionClass pane " +
  "group origin pin generation incarnation leaderBirth tty agentProcessIdentity parent parentBirth exe argv").split(" ");
// One cmdline read: the raw bytes and the NUL-terminated argv the kernel prints; anything else is unknown evidence.
function cmd(pid: number) {
  const raw = readFileSync(`/proc/${pid}/cmdline`);
  if (raw.at(-1) !== 0) throw Error("unterminated cmdline");
  return { raw, argv: raw.toString().split("\0").slice(0, -1) };
}
// A namespace is read only from an exact `pid:[N]` or `net:[N]` link; any other link is unknown evidence.
function ns(pid: number | "self", kind: "pid" | "net") {
  const n = /^(pid|net):\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/ns/${kind}`));
  if (n?.[1] !== kind || !NS.test(n[2]!)) throw Error("malformed namespace link");
  return n[2]!;
}
function frame(pid: number, group?: number, l?: { group: number; leader: number; tty: number; parent: number }) {
  const p = readPtyProcess(pid), { machineId, bootId } = readProcessFrame(), pidNamespace = ns("self", "pid"), nsNet = ns("self", "net");
  if (!p || !tick(p.birth) || /[TtZxX]/.test(p.state) || !isMachineId(machineId) || !isWellFormedBootId(bootId) || (group && p.foregroundProcessGroup !== group) ||
      (l && (p.processGroup !== l.group || p.session !== l.leader || p.tty !== l.tty || p.parent !== l.parent)) || ns(pid, "pid") !== pidNamespace || ns(pid, "net") !== nsNet)
    throw Error("unknown provider frame");
  return { machineId, bootId, pidNamespace, nsNet, pid, startTime: Number(p.birth) };
}
type Launch = { leader: number; entry: string; invocation: string; cwd: string; run: string; host: string; launchId: string; sessionClass: string;
  pane?: string | undefined; group: number; origin: string[]; pin?: string | undefined; generation?: string | undefined; incarnation?: string | undefined };
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const BOOT = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/, UUID = new RegExp(BOOT.source, "i");
const ORIGIN = ["H2A_JOB_ID", "REMOTE_JOB_ID", "H2A_SUBAGENT", "CLAUDE_CODE_CHILD_SESSION", "REMOTE_DELEGATE_DEPTH", "H2A_LANE_CONDUCTOR"];
const PIN_FLAG: Record<string, string> = { claude: "--session-id", codex: "resume", muse: "resume" };
// One explicit h2a launch pin: Claude `--session-id <uuid>` as the first two arguments, Codex `resume <uuid>` as the subcommand
// and its first positional. Any later session, resume, continue, fork or --last token before an end-of-options delimiter pins nothing.
function pinOf(host: string, args: readonly string[]): string | undefined {
  const end = args.indexOf("--"), rest = args.slice(2, end < 0 ? undefined : end);
  const banned = host === "claude" ? /^(-[^-]*[rc]|--(resume|continue|fork-session|session-id|from-pr)(=|$))/ : /^(--last|--all|resume|fork|exec|e)$/;
  return PIN_FLAG[host] && args[0] === PIN_FLAG[host] && UUID.test(args[1] ?? "") && !rest.some(a => banned.test(a)) ? args[1] : undefined;
}
// The arguments after the program token, only when that token names the launched provider (one cmdline read).
function argsOf(launch: { entry: string; host: string }, exe: string, argv: readonly string[]) {
  const node = exe === realpathSync(process.execPath), program = node ? argv[1] : argv[0];
  return program && (node ? program.startsWith("/") && realpathSync(program) === launch.entry : exe === launch.entry && basename(program) === launch.host)
    ? argv.slice(node ? 2 : 1) : undefined;
}
function observe(launch: Launch) {
  const { leader, entry, invocation, cwd, group } = launch, root = readPtyProcess(leader)!;
  if (!tick(root.birth) || !root.tty || group <= 0 || root.session !== leader || root.foregroundProcessGroup !== group) throw Error();
  if (["sh", "bash", "dash", "zsh", "fish"].includes(basename(entry))) throw Error();
  const candidates = [], queue = [{ pid: leader, parent: root.parent }];
  for (const { pid, parent } of queue) {
    if (queue.length > 16) throw Error();
    const p = readPtyProcess(pid)!, path = `/proc/${pid}`;
    if (!tick(p.birth) || p.parent !== parent || p.session !== leader || p.tty !== root.tty || p.foregroundProcessGroup !== group) throw Error();
    const exe = readlinkSync(path + "/exe"), { raw, argv } = cmd(pid), args = abs(exe) ? argsOf(launch, exe, argv) : fail();
    if (p.processGroup === group && args && digest(args) === invocation && readlinkSync(path + "/cwd") === cwd) {
      // A pinned launch also binds the digest of its full NUL-delimited argv, program path included.
      const parentBirth = readPtyProcess(parent)!.birth;
      if (!tick(parentBirth)) throw Error();
      candidates.push({ agentProcessIdentity: frame(pid, group), parent, parentBirth, exe, ...(launch.pin ? { argv: sha(raw) } : {}) });
    } else if (pid === leader || parent === leader) {
      // The kernel prints each child as "<pid> "; any other children file is unknown evidence.
      const kids = readFileSync(`${path}/task/${pid}/children`, "latin1");
      if (!/^(?:[1-9]\d* )*$/.test(kids)) throw Error();
      queue.push(...kids.split(" ").slice(0, -1).map(child => ({ pid: +child, parent: pid })));
    }
  }
  if (candidates.length !== 1) throw Error();
  return { ...launch, leaderBirth: root.birth, tty: root.tty, ...candidates[0]! };
}
export type ProviderEvidence = ReturnType<typeof observe> & { attachmentId: string };
const file = (root: string, p: ReturnType<typeof frame>) => join(root, "provider-launches", digest([p.bootId, p.pidNamespace, String(p.pid), String(p.startTime)]));
// observe() only matches a native binary (exe === entry) or a node script run
// by its own shebang (argv[1] === entry). Any other entry, e.g. a #!/bin/sh
// wrapper that execs a different program, can never produce evidence.
function observable(entry: string) {
  const fd = openSync(entry, "r"), head = Buffer.alloc(256);
  try {
    const text = head.subarray(0, readSync(fd, head, 0, head.length, 0)).toString("latin1");
    return text.startsWith("\x7fELF") || /^#![^\n]*\bnode\b/.test(text);
  } finally { closeSync(fd); }
}
type Foreground = import("./native-agent-presence.js").NativeLaunchForeground;
export function providerLaunch(host: string, command: string, args: readonly string[], cwd: string, run: string, sessionClass: string, env: NodeJS.ProcessEnv = process.env) {
  const origin = ORIGIN.filter(k => process.env[k]?.trim() || env[k]?.trim());
  const root = process.env.H2A_ROOT ?? join(homedir(), "h2a-workspace", ".h2a"), launchId = randomUUID(), pin = pinOf(host, args);
  type Native = { readonly id: string; readonly generation: string; readonly incarnation: string };
  return (leader: number, terminal: string | Foreground | ((timeoutMs: number) => Foreground), native?: Native) => {
    // The native host reply must name this run; only then are its generation and incarnation bound to the record.
    const bound = native?.id === run && text(native.generation) && text(native.incarnation) ? { generation: native.generation, incarnation: native.incarnation } : {};
    try {
      if (basename(command) !== host || !HOSTS.includes(host)) return;
      const entry = realpathSync(command.includes("/") ? command : env.PATH!.split(":").map(d => join(d, command)).find(existsSync)!);
      const pane = typeof terminal === "string" ? terminal : undefined, birth = readPtyProcess(leader)?.birth;
      if (!birth || (pane !== undefined && !/^%\d+$/.test(pane)) || !observable(entry)) return;
      const deadline = performance.now() + 1500, pause = new Int32Array(new SharedArrayBuffer(4));
      for (; performance.now() < deadline; Atomics.wait(pause, 0, 0, 20)) {
        let record;
        try {
          // Local /proc candidate first: the host foreground probe (one op.js
          // process per call) only confirms an already observed provider.
          const group = readPtyProcess(leader)!.foregroundProcessGroup;
          if (group <= 0) continue;
          record = observe({ leader, entry, invocation: digest(args), cwd: realpathSync(cwd), run, host, launchId, sessionClass, pane, group, origin, pin, ...bound });
          if (typeof terminal !== "string") {
            const state = typeof terminal === "function" ? terminal(Math.max(1, Math.ceil(deadline - performance.now()))) : terminal;
            if (state.applicationFacet !== "cli" || state.foregroundProcessGroup !== group) continue;
          }
        } catch { continue; }
        if (record.leaderBirth !== birth || JSON.stringify(observe(record)) !== JSON.stringify(record) || !wellFormed(record, record.agentProcessIdentity) ||
            performance.now() >= deadline) return;
        mkdirSync(join(root, "provider-launches"), { recursive: true, mode: 0o700 });
        const fd = openSync(file(root, record.agentProcessIdentity), "wx", 0o600);
        try { fchmodSync(fd, 0o600); writeFileSync(fd, JSON.stringify(record)); } finally { closeSync(fd); }
        return record;
      }
    } catch { return; }
  };
}
export function directProvider(root: string, attachmentId: string): ProviderEvidence | undefined {
  try {
    const server = readPtyProcess(process.pid)!, pid = server.parent, identity = frame(pid);
    const bytes = readFileSync(file(root, identity), "utf8"), launch = JSON.parse(bytes);
    if (!Array.isArray(launch.origin) || launch.origin.length || JSON.stringify(identity) !== JSON.stringify(launch.agentProcessIdentity) ||
        JSON.stringify(observe(launch)) !== bytes || JSON.stringify(observe(launch)) !== bytes) return;
    const again = readPtyProcess(process.pid)!;
    if (again.parent === pid && again.birth === server.birth) return { ...launch, attachmentId };
  } catch { return; }
}

/** Reads an owner-only 0600 regular file without following a link; a FIFO or device is refused without blocking. */
function ownFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid?.() || (s.mode & 0o7777) !== 0o600) throw Error("unsafe record");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}
// The running executable, read on every scan (an execve keeps PID and birth); an interpreted provider is never qualified.
const runningBuild = (pid: number) => sha(readFileSync(`/proc/${pid}/exe`));
// The one acceptance function of the writer (before it stores) and the reader (before any exclusion). [] is the only direct origin.
export function wellFormed(l: Record<string, any>, p: Record<string, any>) {
  return Object.keys(l).every(k => KEYS.includes(k)) && Object.keys(p).join() === "machineId,bootId,pidNamespace,nsNet,pid,startTime" &&
    [l.entry, l.cwd, l.exe].every(abs) && is(HEX, l.invocation) && text(l.run) && HOSTS.includes(l.host) && is(BOOT, l.launchId) &&
    ["human", "background"].includes(l.sessionClass) && isMachineId(p.machineId) && tick(l.leaderBirth) && tick(l.parentBirth) &&
    [l.leader, l.group, l.parent, l.tty, p.pid, p.startTime].every(count) && isWellFormedBootId(p.bootId) && is(NS, p.pidNamespace) && is(NS, p.nsNet) &&
    Array.isArray(l.origin) && JSON.stringify(ORIGIN.filter(o => l.origin.includes(o))) === JSON.stringify(l.origin) &&
    (l.pin === undefined ? l.argv === undefined : is(UUID, l.pin) && is(HEX, l.argv)) &&
    (l.pane === undefined || is(/^%\d+$/, l.pane)) && (l.generation === undefined ? l.incarnation === undefined : text(l.generation) && text(l.incarnation));
}
// Established absence of the /proc entry is no run; any other read or parse failure leaves the scan unprovable.
function birth(pid: number) {
  let stat; try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
  const p = readPtyProcess(pid, stat); // that very sample decides
  if (!p || !tick(p.birth)) throw Error("unreadable provider stat");
  return p.birth;
}
export type PinnedProviderRun = { readonly evidence: ReturnType<typeof observe>; readonly pin: string; readonly nativeId: string;
  readonly generation: string; readonly incarnation: string; readonly leader: number };
/** Every live, pinned, natively bound, qualified provider launch, re-observed afresh; any unprovable record leaves the scan incomplete and empty. */
export function readPinnedProviderRuns(root: string): { readonly complete: boolean; readonly runs: readonly PinnedProviderRun[] } {
  const runs: PinnedProviderRun[] = [], dir = join(root, "provider-launches"), refused = { complete: false, runs: [] };
  try {
    let names: string[];
    try { names = readdirSync(dir); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { complete: true, runs }; throw e; }
    const { bootId } = readProcessFrame(), pidNamespace = ns("self", "pid");
    if (!isWellFormedBootId(bootId)) return refused;
    for (const name of names) {
      if (!HEX.test(name)) return refused;
      const bytes = ownFile(join(dir, name)), launch = JSON.parse(bytes), p = launch.agentProcessIdentity;
      // Only a well-formed record stored under its own writer name can establish another boot, namespace or birth, or be skipped.
      if (!p || !wellFormed(launch, p) || name !== basename(file(root, p))) return refused;
      // Gone, reborn under the same PID, or from another boot or namespace: not a live run.
      if (p.bootId !== bootId || p.pidNamespace !== pidNamespace || birth(p.pid) !== String(p.startTime)) continue;
      // tmux, unbound, unpinned or delegated launches are never Remote candidates.
      if (launch.pane !== undefined || launch.pin === undefined || launch.generation === undefined || launch.origin.length) continue;
      // Native image hashed before and after the final frame (foreground group included), link and argv; one final cmdline read.
      const native = launch.exe === launch.entry, build = native ? runningBuild(p.pid) : undefined, observed = JSON.stringify(observe(launch));
      const { raw, argv } = cmd(p.pid), identity = frame(p.pid, launch.group, launch), args = argsOf(launch, readlinkSync(`/proc/${p.pid}/exe`), argv);
      if (observed !== bytes || name !== basename(file(root, identity)) || JSON.stringify(identity) !== JSON.stringify(p) || sha(raw) !== launch.argv ||
          !args || digest(args) !== launch.invocation || pinOf(launch.host, args) !== launch.pin || (native && runningBuild(p.pid) !== build)) return refused;
      if (build && qualifiedBuild(launch.host, PIN_FLAG[launch.host]!, build)) runs.push({ evidence: launch, pin: launch.pin, nativeId: launch.run, generation: launch.generation,
        incarnation: launch.incarnation, leader: launch.leader });
    }
    return { complete: true, runs };
  } catch { return refused; }
}

import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync,
  writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { launchChildren } from "./native-terminal/application-facet.js";
import { readPtyProcess } from "./proc-cpu.js";
import { readProcessFrame } from "./proc-identity.js";
const digest = (args: readonly string[]) => createHash("sha256").update(JSON.stringify(args)).digest("hex");
function frame(pid: number) {
  const p = readPtyProcess(pid), { machineId, bootId, pidNamespace, nsNet } = readProcessFrame();
  if (!p || !Number.isSafeInteger(+p.birth) || +p.birth <= 0 || /[TtZxX]/.test(p.state) || !machineId || !bootId || !pidNamespace || !nsNet ||
      readlinkSync(`/proc/${pid}/ns/pid`) !== `pid:[${pidNamespace}]` || readlinkSync(`/proc/${pid}/ns/net`) !== `net:[${nsNet}]`)
    throw Error("unknown provider frame");
  return { machineId, bootId, pidNamespace, nsNet, pid, startTime: Number(p.birth) };
}
type Launch = { leader: number; entry: string; invocation: string; cwd: string; run: string; host: string;
  launchId: string; sessionClass: string; pane?: string | undefined; group: number; origin: string[];
  pin?: string | undefined; generation?: string | undefined; incarnation?: string | undefined };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIN_FLAG: Record<string, string> = { claude: "--session-id", codex: "resume" };
// One explicit h2a launch pin (Claude `--session-id <uuid>`, Codex `resume <id>`); a repeat or any resume/continue/fork form pins nothing.
function pinOf(host: string, args: readonly string[]): string | undefined {
  const flag = PIN_FLAG[host], at = flag ? args.indexOf(flag) : -1;
  const banned = host === "claude" ? /^(-r|-c|--resume|--continue|--fork-session)$|^--(session-id|resume)=/ : /^(--last|fork|exec|e)$/;
  return at >= 0 && args.lastIndexOf(flag!) === at && !args.some(a => banned.test(a)) && UUID.test(args[at + 1] ?? "") ? args[at + 1] : undefined;
}
function observe(launch: Launch) {
  const { leader, entry, invocation, cwd, group } = launch, root = readPtyProcess(leader)!;
  if (!root.tty || group <= 0 || root.session !== leader || root.foregroundProcessGroup !== group) throw Error();
  if (["sh", "bash", "dash", "zsh", "fish"].includes(basename(entry))) throw Error();
  const candidates = [], queue = [{ pid: leader, parent: root.parent }];
  for (const { pid, parent } of queue) {
    if (queue.length > 16) throw Error();
    const p = readPtyProcess(pid)!, path = `/proc/${pid}`;
    if (p.parent !== parent || p.session !== leader || p.tty !== root.tty || p.foregroundProcessGroup !== group) throw Error();
    const exe = readlinkSync(path + "/exe"), argv = readFileSync(path + "/cmdline", "utf8").split("\0").slice(0, -1);
    const node = exe === realpathSync(process.execPath), program = node ? argv[1] : argv[0];
    if (p.processGroup === group && program && (node ? program.startsWith("/") && realpathSync(program) === entry : exe === entry && basename(program) === launch.host) &&
        digest(argv.slice(node ? 2 : 1)) === invocation && readlinkSync(path + "/cwd") === cwd) {
      candidates.push({ agentProcessIdentity: frame(pid), parent, parentBirth: readPtyProcess(parent)!.birth, exe });
    } else if (pid === leader || parent === leader) queue.push(...launchChildren(pid).map(child => ({ pid: child, parent: pid })));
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
  const origin = ["H2A_JOB_ID", "REMOTE_JOB_ID", "H2A_SUBAGENT", "CLAUDE_CODE_CHILD_SESSION", "REMOTE_DELEGATE_DEPTH", "H2A_LANE_CONDUCTOR"]
    .filter(k => process.env[k]?.trim() || env[k]?.trim());
  const root = process.env.H2A_ROOT ?? join(homedir(), "h2a-workspace", ".h2a"), launchId = randomUUID(), pin = pinOf(host, args);
  type Native = { readonly id: string; readonly generation: string; readonly incarnation: string };
  return (leader: number, terminal: string | Foreground | ((timeoutMs: number) => Foreground), native?: Native) => {
    // The native host reply must name this run; only then are its generation and incarnation bound to the record.
    const bound = native?.id === run && native.generation && native.incarnation ? { generation: native.generation, incarnation: native.incarnation } : {};
    try {
      if (basename(command) !== host || !["claude", "muse", "codex", "agy", "vibe", "gemini", "opencode"].includes(host)) return;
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
        if (record.leaderBirth !== birth || JSON.stringify(observe(record)) !== JSON.stringify(record) || performance.now() >= deadline) return;
        mkdirSync(join(root, "provider-launches"), { recursive: true, mode: 0o700 });
        writeFileSync(file(root, record.agentProcessIdentity), JSON.stringify(record), { mode: 0o600, flag: "wx" });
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

/** Reads an owner-only regular file without following a link. */
function ownFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0) throw Error("unsafe record");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}
const builds = new Map<string, string>();
// Source-gap (RULING-15b): no host is qualified. Remote needs redacted evidence, per installed build and pin mode,
// that the pin fixes the conversation for the process lifetime. Missing or unreadable evidence qualifies nothing.
function qualified(root: string, launch: Launch) {
  try {
    const s = statSync(launch.entry), key = [launch.entry, s.dev, s.ino, s.size, s.mtimeMs].join();
    const build = builds.get(key) ?? createHash("sha256").update(readFileSync(launch.entry)).digest("hex"), mode = PIN_FLAG[launch.host]!;
    builds.set(key, build);
    const evidence = ownFile(join(root, "provider-qualifications", digest([launch.host, mode, build])));
    return evidence === JSON.stringify({ host: launch.host, mode, build, scope: "process-lifetime" });
  } catch { return false; }
}
export type PinnedProviderRun = { readonly evidence: ReturnType<typeof observe>; readonly pin: string; readonly nativeId: string;
  readonly generation: string; readonly incarnation: string; readonly leader: number };
/** Every live, pinned, natively bound and qualified provider launch, re-observed afresh from provider-launches.
 * Any record that cannot be proven or refuted makes the scan incomplete, and an incomplete scan carries no run. */
export function readPinnedProviderRuns(root: string): { readonly complete: boolean; readonly runs: readonly PinnedProviderRun[] } {
  const runs: PinnedProviderRun[] = [], dir = join(root, "provider-launches"), refused = { complete: false, runs: [] };
  try {
    if (!existsSync(dir)) return { complete: true, runs };
    const { bootId, pidNamespace } = readProcessFrame();
    for (const name of readdirSync(dir)) {
      const bytes = ownFile(join(dir, name)), launch = JSON.parse(bytes), p = launch.agentProcessIdentity;
      // Gone, reborn under the same PID, or from another boot or namespace: not a live run.
      if (!bootId || p.bootId !== bootId || p.pidNamespace !== pidNamespace || readPtyProcess(p.pid)?.birth !== String(p.startTime)) continue;
      // tmux, unbound, unpinned or delegated launches are never Remote candidates.
      if (launch.pane !== undefined || !launch.pin || !launch.generation || !launch.incarnation || !Array.isArray(launch.origin) || launch.origin.length) continue;
      const observed = JSON.stringify(observe(launch)), argv = readFileSync(`/proc/${p.pid}/cmdline`, "utf8").split("\0").slice(0, -1);
      const identity = frame(p.pid);
      if (observed !== bytes || name !== basename(file(root, identity)) || JSON.stringify(identity) !== JSON.stringify(p) ||
          pinOf(launch.host, argv.slice(launch.exe === launch.entry ? 1 : 2)) !== launch.pin) return refused;
      if (qualified(root, launch)) runs.push({ evidence: launch, pin: launch.pin, nativeId: launch.run, generation: launch.generation,
        incarnation: launch.incarnation, leader: launch.leader });
    }
    return { complete: true, runs };
  } catch { return refused; }
}

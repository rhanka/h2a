import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { readPtyProcess } from "./proc-cpu.js";
import { readProcessFrame } from "./proc-identity.js";

const digest = (args: readonly string[]) => createHash("sha256").update(JSON.stringify(args)).digest("hex");
function frame(pid: number) {
  const p = readPtyProcess(pid), { machineId, bootId, pidNamespace, nsNet } = readProcessFrame();
  if (!p || /[TtZxX]/.test(p.state) || !machineId || !bootId || !pidNamespace || !nsNet ||
      readlinkSync(`/proc/${pid}/ns/pid`) !== `pid:[${pidNamespace}]` || readlinkSync(`/proc/${pid}/ns/net`) !== `net:[${nsNet}]`)
    throw Error("unknown provider frame");
  if (!Number.isSafeInteger(Number(p.birth)) || Number(p.birth) <= 0) throw Error();
  return { machineId, bootId, pidNamespace, nsNet, pid, startTime: Number(p.birth) };
}
type Launch = { leader: number; entry: string; invocation: string; cwd: string; run: string; host: string;
  launchId: string; sessionClass: string; pane?: string | undefined; group: number; origin: string[] };
function observe(launch: Launch) {
  const { leader, entry, invocation, cwd, group } = launch, root = readPtyProcess(leader)!;
  if (root.session !== leader || !root.tty || group <= 0 || root.foregroundProcessGroup !== group) throw Error();
  // Inspect the new terminal only (guardian → wrapper → provider). Never accept the leader.
  const candidates = [];
  const queue = [leader];
  for (const parent of queue) {
    if (queue.length > 16) throw Error();
    const children = readFileSync(`/proc/${parent}/task/${parent}/children`, "utf8").trim();
    for (const pid of children ? children.split(/\s+/).map(Number) : []) {
      const p = readPtyProcess(pid)!, path = `/proc/${pid}`;
      if (p.parent !== parent || p.session !== leader || p.tty !== root.tty || p.foregroundProcessGroup !== group) throw Error();
      const exe = readlinkSync(path + "/exe"), argv = readFileSync(path + "/cmdline", "utf8").split("\0").slice(0, -1);
      if (["sh", "bash", "dash", "zsh", "fish"].includes(basename(exe)) && exe === entry) throw Error();
      const node = exe === realpathSync(process.execPath);
      if (p.processGroup === group && (node ? argv[1]?.startsWith("/") && realpathSync(argv[1]) === entry : exe === entry) &&
          digest(argv.slice(node ? 2 : 1)) === invocation && readlinkSync(path + "/cwd") === cwd) {
        candidates.push({ agentProcessIdentity: frame(pid), parent, parentBirth: readPtyProcess(parent)!.birth, exe });
      } else if (parent === leader) queue.push(pid);
    }
  }
  if (candidates.length !== 1) throw Error();
  return { ...launch, leaderBirth: root.birth, tty: root.tty, ...candidates[0]! };
}
export type ProviderEvidence = ReturnType<typeof observe> & { attachmentId: string };
const file = (root: string, p: ReturnType<typeof frame>) => join(root, "provider-launches", digest([p.bootId, p.pidNamespace, String(p.pid), String(p.startTime)]));
export function providerLaunch(host: string, command: string, args: readonly string[], cwd: string, run: string, sessionClass: string, env: NodeJS.ProcessEnv = process.env) {
  // Snapshot provenance before the wrappers scrub caller markers. Store names only.
  const origin = ["H2A_JOB_ID", "REMOTE_JOB_ID", "H2A_SUBAGENT", "CLAUDE_CODE_CHILD_SESSION", "REMOTE_DELEGATE_DEPTH", "H2A_LANE_CONDUCTOR"]
    .filter(k => process.env[k]?.trim() || env[k]?.trim());
  const root = process.env.H2A_ROOT ?? join(homedir(), "h2a-workspace", ".h2a"), launchId = randomUUID();
  return (leader: number, terminal: string | { applicationFacet?: string; foregroundProcessGroup?: number | null }) => {
    try {
      if (basename(command) !== host || !["claude", "muse", "codex", "agy", "vibe", "gemini", "opencode"].includes(host)) return;
      const entry = realpathSync(command.includes("/") ? command : env.PATH!.split(":").map(d => join(d, command)).find(existsSync)!);
      const pane = typeof terminal === "string" ? terminal : undefined;
      const group = typeof terminal === "string" ? readPtyProcess(leader)!.foregroundProcessGroup :
        terminal.applicationFacet === "cli" ? terminal.foregroundProcessGroup : undefined;
      if (!group || (pane !== undefined && !/^%\d+$/.test(pane))) return;
      const record = observe({ leader, entry, invocation: digest(args), cwd: realpathSync(cwd), run, host, launchId, sessionClass, pane, group, origin });
      if (JSON.stringify(observe(record)) !== JSON.stringify(record)) return;
      mkdirSync(join(root, "provider-launches"), { recursive: true, mode: 0o700 });
      writeFileSync(file(root, record.agentProcessIdentity), JSON.stringify(record), { mode: 0o600, flag: "wx" });
      return record;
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

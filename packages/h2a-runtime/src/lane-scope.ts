import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { redactSecrets } from "./launch-context.js";
import { scrubSecret } from "./secret-scrubber.js";

export type ScopePropertyKey = "MemoryHigh" | "MemoryMax" | "TasksMax" | "MemorySwapMax" | "CPUQuota" | "IOWeight";
export type ScopeProperties = {
  MemoryHigh: string | number; MemoryMax: string | number; TasksMax: string | number;
  MemorySwapMax?: string | number; CPUQuota?: string | number; IOWeight?: string | number;
};
export type CommandOutput = { status: number | null; stdout: string; stderr: string; error?: Error };
export type ScopeInspection = {
  ok: boolean; active: boolean; activeState?: string; cgroupPath?: string; invocationId?: string;
  populated?: boolean; runtimeMaxMs?: number; reason?: string;
};
export type ScopeStopResult = {
  stopped: boolean; populatedZero: boolean; invocationId?: string; cgroupPath?: string; reason?: string;
};
export type ScopeTarget = { cgroupPath?: string; slice?: string; invocationId?: string; centralCgroup?: string };
export type TransientScopeSpec = {
  unit: string; slice: string; properties: ScopeProperties; runtimeLimitMs: number; centralCgroup: string;
  nice?: number; description?: string; command: string; args: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv;
};
export type FixedScopeSpec = Omit<TransientScopeSpec, "properties" | "runtimeLimitMs"> & {
  budget: "fixed";
  properties: Partial<ScopeProperties> & Pick<ScopeProperties, "MemoryMax" | "CPUQuota" | "IOWeight">;
  runtimeLimitMs?: never;
};
type ScopeSpec = (TransientScopeSpec & { budget?: never }) | FixedScopeSpec;
export type ScopeIdentity = { cgroupPath: string; invocationId: string };
export type StartTransientUnitReq = Pick<
  TransientScopeSpec, "unit" | "slice" | "properties" | "runtimeLimitMs" | "nice" | "description"
> & { pid: number };
export type LaneScopeDeps = {
  platform?: NodeJS.Platform; runSystemctl?: (args: readonly string[]) => CommandOutput;
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  startTransientUnit?: (req: StartTransientUnitReq) => CommandOutput;
  readProcCgroup?: (pid: number | "self") => string; readCgroupFile?: (path: string) => string;
  cgroupRoot?: string; verifyTimeoutMs?: number; pollIntervalMs?: number;
  beforeRelease?: (identity: ScopeIdentity) => void;
  /** Fallback for an absent XDG_RUNTIME_DIR; defaults to /run/user/<uid>. */
  runtimeDir?: string; uid?: number;
};
export type ScopeRunResult =
  | {
      ok: true; unit: string; slice: string; cgroupPath: string; invocationId?: string;
      exitCode: number | null; signal: NodeJS.Signals | null; stopResult: ScopeStopResult;
    }
  | {
      ok: false; code: "lane-isolation-unavailable" | "lane-termination-uncertain"; reason: string;
      stopResult?: ScopeStopResult; cgroupPath?: string; invocationId?: string;
      exitCode?: number | null; signal?: NodeJS.Signals | null; timedOut?: boolean;
    };
type BudgetSpec = Pick<
  ScopeSpec, "unit" | "slice" | "properties" | "centralCgroup" | "runtimeLimitMs" | "nice" | "description" | "budget"
>;
export type ScopeAllocation = { tmpDir: string; tmpDev: number; tmpIno: number };

export function canonicalScopeDirectory(path: string): string {
  if (!isAbsolute(path) || realpathSync(path) !== path || !lstatSync(path).isDirectory()) {
    throw new Error("expected a canonical scope directory");
  }
  return path;
}

function containsPath(parent: string, path: string): boolean {
  const fromParent = relative(parent, path);
  return !isAbsolute(fromParent) && fromParent !== ".." && !fromParent.startsWith(`..${sep}`);
}

export function validateScopeTmpBase(base: string, excluded: readonly string[]): string {
  canonicalScopeDirectory(base);
  const overlaps = (path: string) => containsPath(base, path) || containsPath(path, base);
  if (base === "/" || /^\/(?:private\/)?(?:tmp|var\/tmp)(?:\/|$)/.test(base) ||
      excluded.some((path) => {
        if (!isAbsolute(path)) throw new Error("protected path must be absolute");
        return overlaps(path) || overlaps(realpathSync(path));
      })) {
    throw new Error("scope temporary base overlaps a protected path");
  }
  return base;
}

export function persistScopeOwnership(path: string, ownership: object, exclusive = false): void {
  const staged = join(dirname(path), `.${randomUUID()}.lane.tmp`);
  try {
    writeFileSync(staged, JSON.stringify(ownership), { flag: "wx", mode: 0o600, flush: true });
    if (exclusive) linkSync(staged, path);
    else renameSync(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
}

export function allocateScopeRun(path: string, tmpBase: string, ownership: object): ScopeAllocation {
  validateScopeTmpBase(tmpBase, []);
  const tmpDir = mkdtempSync(join(tmpBase, `${basename(path, ".lane.json")}-`));
  try {
    const stat = lstatSync(tmpDir);
    const allocation = { tmpDir, tmpDev: stat.dev, tmpIno: stat.ino };
    persistScopeOwnership(path, { ...ownership, ...allocation }, true);
    return allocation;
  } catch (error) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
}

export function removeScopeRunTmp(tmpBase: string, { tmpDir, tmpDev, tmpIno }: ScopeAllocation): void {
  validateScopeTmpBase(tmpBase, []);
  if (dirname(tmpDir) !== tmpBase || join(tmpBase, basename(tmpDir)) !== tmpDir) {
    throw new Error("scope temporary directory is outside its allocation base");
  }
  const stat = lstatSync(tmpDir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.dev !== tmpDev || stat.ino !== tmpIno) {
    throw new Error("scope temporary directory changed");
  }
  rmSync(tmpDir, { recursive: true });
}
const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9_.@-]*\.scope$/;
const SLICE_RE = /^[A-Za-z0-9][A-Za-z0-9_.@-]*\.slice$/;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const PROP_KEYS: readonly ScopePropertyKey[] = [
  "MemoryHigh", "MemoryMax", "TasksMax", "MemorySwapMax", "CPUQuota", "IOWeight",
];
const MEM_MULT: Record<string, number> = {
  "": 1, B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4, P: 1024 ** 5, E: 1024 ** 6,
};
const FILE_MAP: Record<ScopePropertyKey, string> = {
  MemoryHigh: "memory.high", MemoryMax: "memory.max", MemorySwapMax: "memory.swap.max",
  TasksMax: "pids.max", CPUQuota: "cpu.max", IOWeight: "io.weight",
};
const TIME_UNIT_MS: Record<string, number> = {
  us: 0.001, usec: 0.001, ms: 1, msec: 1, s: 1_000, sec: 1_000, m: 60_000, min: 60_000,
  h: 3_600_000, hr: 3_600_000, d: 86_400_000,
};
const GATE_JS =
  'const[c,...a]=process.argv.slice(1);let b="",g=0,e=0;const go=async()=>{if(g)return;g=1;' +
  'const{spawn}=await import("node:child_process");const p=spawn(c,a,{stdio:["pipe","inherit","inherit"],' +
  'shell:false});const r=b.slice(b.indexOf("GO\\n")+3);if(r)p.stdin.write(r);process.stdin.pipe(p.stdin);' +
  'if(e)p.stdin.end();p.on("exit",(x,s)=>s?process.kill(process.pid,s):process.exit(x??1));p.on("error",()=>' +
  'process.exit(127))};process.stdin.setEncoding("utf8");process.stdin.on("data",d=>{b+=d;if(b.includes("GO\\n"))' +
  'void go()});process.stdin.on("end",()=>{e=1;if(!g)process.exit(1)})';
const failIf = (cond: boolean, msg: string): void => {
  if (cond) {
    throw new Error(msg);
  }
};
const checkText = (v: string, label: string, re?: RegExp): string => {
  failIf(typeof v !== "string" || !v || CTRL_RE.test(v) || v.includes(".."), `invalid ${label}`);
  failIf(re !== undefined && !re.test(v), `invalid ${label}: ${v}`);
  return v;
};
const normCg = (p: string | undefined): string => (typeof p === "string" ? p.trim().replace(/\/+$/, "") : "");
const isValidScopeCg = (cg: string, unit: string, slice?: string, central?: string): boolean => {
  if (!cg || !cg.startsWith("/") || CTRL_RE.test(cg) || cg.split("/").includes("..") || !cg.endsWith(`/${unit}`)) {
    return false;
  }
  if (slice && !cg.includes(`/${slice}/`)) {
    return false;
  }
  const c = normCg(central);
  return !c || (cg !== c && !cg.startsWith(`${c}/`));
};
const formatRuntimeMaxSec = (ms: number): string => (ms % 1_000 === 0 ? `${ms / 1_000}s` : `${ms}ms`);
function parseRuntimeMaxUSec(raw: string): number | undefined {
  const text = raw.trim();
  if (!text || text === "infinity" || CTRL_RE.test(text)) {
    return undefined;
  }
  if (/^\d+$/.test(text)) {
    const us = Number(text);
    return Number.isFinite(us) && us > 0 ? us / 1_000 : undefined;
  }
  let total = 0;
  for (const part of text.split(/\s+/)) {
    const m = /^(\d+(?:\.\d+)?)(usec|us|msec|ms|sec|s|min|m|hr|h|d)$/i.exec(part);
    const mult = m ? TIME_UNIT_MS[m[2]!.toLowerCase()] : undefined;
    if (!m || mult === undefined) {
      return undefined;
    }
    total += Number(m[1]) * mult;
  }
  return Number.isFinite(total) && total > 0 ? total : undefined;
}
function parseProp(k: ScopePropertyKey, raw: string | number): number {
  if (k === "CPUQuota") {
    const m = typeof raw === "string" ? /^(\d+(?:\.\d+)?)%$/.exec(raw) : null;
    const pct = m && !CTRL_RE.test(raw as string) ? Number(m[1]) : NaN;
    failIf(!Number.isFinite(pct) || pct <= 0, `invalid CPUQuota: ${String(raw)}`);
    return pct;
  }
  if (k === "TasksMax" || k === "IOWeight") {
    const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
    failIf(!Number.isSafeInteger(n) || n < 1 || n > (k === "IOWeight" ? 10_000 : 1_000_000), `invalid ${k}`);
    return n;
  }
  const m = typeof raw === "string" && raw === raw.trim() ? /^(\d+(?:\.\d+)?)([KMGTPE]?B?)?$/i.exec(raw) : null;
  const val = typeof raw === "number"
    ? raw : m ? Math.floor(Number(m[1]) * (MEM_MULT[(m[2] ?? "").toUpperCase().replace(/B$/, "")] ?? 1)) : NaN;
  failIf(!Number.isSafeInteger(val) || (k === "MemorySwapMax" ? val < 0 : val <= 0), `invalid ${k}: ${String(raw)}`);
  return val;
}
function validateBudget(s: BudgetSpec): Record<ScopePropertyKey, number> {
  checkText(s.slice, "slice", SLICE_RE);
  checkText(s.unit, "unit", UNIT_RE);
  failIf(!checkText(s.centralCgroup, "centralCgroup").startsWith("/"), "centralCgroup must be absolute");
  failIf(!normCg(s.centralCgroup), "central is in the root cgroup, cannot prove a sibling scope");
  if (s.budget === "fixed") {
    failIf(s.runtimeLimitMs !== undefined, "unexpected runtimeLimitMs");
  } else {
    const limit = s.runtimeLimitMs ?? 0;
    failIf(!Number.isSafeInteger(limit) || limit <= 0, "invalid runtimeLimitMs");
  }
  failIf(s.nice !== undefined && (!Number.isInteger(s.nice) || s.nice < -20 || s.nice > 19), "invalid nice");
  if (s.description !== undefined) {
    checkText(s.description, "description");
  }
  const p = s.properties as Record<string, string | number | undefined>;
  Object.keys(p).forEach((k) => failIf(!PROP_KEYS.includes(k as ScopePropertyKey), `unsupported property: ${k}`));
  const required = s.budget === "fixed" ? ["MemoryMax", "CPUQuota", "IOWeight"] : ["MemoryHigh", "MemoryMax", "TasksMax"];
  failIf(required.some((key) => p[key] === undefined), "incomplete budget");
  const lim = Object.fromEntries(
    PROP_KEYS.map((k) => [k, p[k] !== undefined ? parseProp(k, p[k]!) : -1]),
  ) as Record<ScopePropertyKey, number>;
  failIf(lim.MemoryHigh > lim.MemoryMax, "MemoryHigh exceeds MemoryMax");
  return lim;
}
/** Some CLIs start their MCP server without XDG_RUNTIME_DIR, which every systemd --user client needs to find its bus. */
function withUserRuntimeDir(env: NodeJS.ProcessEnv, deps: LaneScopeDeps): NodeJS.ProcessEnv {
  const uid = deps.uid ?? process.getuid?.();
  if (env.XDG_RUNTIME_DIR || uid === undefined) return env;
  const dir = deps.runtimeDir ?? `/run/user/${uid}`;
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && stat.uid === uid ? { ...env, XDG_RUNTIME_DIR: dir } : env;
  } catch {
    return env;
  }
}
const STDERR_CAPTURE_MAX = 8_192;
const STDERR_REASON_MAX = 400;
const SECRET_NAME = "token|secret|passw|pwd|key|auth|credential|cookie";
/** One bounded line: credential values from the environment and credential-shaped text are redacted before the cut. */
function describeLauncherStderr(raw: string, env: NodeJS.ProcessEnv): string {
  const secrets = Object.entries(env)
    .flatMap(([name, value]) => (value && value.length >= 4 && new RegExp(SECRET_NAME, "i").test(name) ? [value] : []))
    .sort((a, b) => b.length - a.length);
  const text = redactSecrets(secrets.reduce((acc, secret) => scrubSecret(acc, secret), raw))
    .replace(new RegExp(`((?:${SECRET_NAME})[\\w-]*\\s*[=:]\\s*)\\S+`, "gi"), "$1[REDACTED]")
    .replace(/:\/\/[^/\s]*@/g, "://[REDACTED]@").replace(/[\x00-\x20\x7f-\x9f]+/g, " ").trim();
  if (!text) return "";
  return `; systemd-run stderr: ${text.length > STDERR_REASON_MAX ? `${text.slice(0, STDERR_REASON_MAX)}…` : text}`;
}
const runCmd = (cmd: string, args: readonly string[], deps: LaneScopeDeps): CommandOutput => {
  const r = spawnSync(cmd, args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000, env: withUserRuntimeDir(process.env, deps),
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { error: r.error } : {}) };
};
const readCg = (root: string, cg: string, file: string, deps: LaneScopeDeps): string =>
  (deps.readCgroupFile ?? ((p) => readFileSync(p, "utf8")))(`${root.replace(/\/+$/, "")}${cg}/${file}`).trim();
function checkProp(key: ScopePropertyKey, exp: number, root: string, cg: string, deps: LaneScopeDeps): string | void {
  const raw = readCg(root, cg, FILE_MAP[key], deps);
  if (key === "CPUQuota") {
    const [q, p] = raw.split(/\s+/).map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
    return q && p && Math.abs((q / p) * 100 - exp) <= 1 ? undefined : `cpu.max invalid (${raw})`;
  }
  const tok = key === "IOWeight" ? (/(?:^|\n)default\s+(\d+)(?:\n|$)/.exec(raw)?.[1] ?? raw) : raw;
  const val = /^\d+$/.test(tok) ? Number(tok) : NaN;
  const ok = key === "IOWeight" ? val === exp : key === "TasksMax"
    ? val > 0 && val <= exp : (key === "MemorySwapMax" ? val >= 0 : val > 0) && val <= exp + 4096;
  return Number.isSafeInteger(val) && ok ? undefined : `${FILE_MAP[key]} invalid (${raw})`;
}
/** Build fixed systemd-run --user --scope argv with shell:false safety and validated Q0 budget. */
export function buildTransientScopeArgs(spec: ScopeSpec): string[] {
  validateBudget(spec);
  checkText(spec.command, "command");
  checkText(spec.cwd, "cwd");
  spec.args.forEach((a) => failIf(typeof a !== "string" || a.includes("\0"), "invalid scope command argument"));
  const pArgs = PROP_KEYS.flatMap((k) =>
    spec.properties[k] !== undefined ? ["-p", `${k}=${spec.properties[k]}`] : [],
  );
  return [
    "--user", "--scope", `--slice=${spec.slice}`, `--unit=${spec.unit}`,
    ...(spec.nice !== undefined ? [`--nice=${spec.nice}`] : []),
    ...(spec.description !== undefined ? [`--description=${spec.description}`] : []),
    ...pArgs, ...(spec.budget === "fixed" ? [] : ["-p", `RuntimeMaxSec=${formatRuntimeMaxSec(spec.runtimeLimitMs)}`]),
    "--", spec.command, ...spec.args,
  ];
}
/** Verify scope cgroup placement outside centralCgroup and read back effective properties. */
export function verifyScopeCgroup(
  spec: BudgetSpec, cgroupPath: string, deps: LaneScopeDeps = {},
): { ok: true; cgroupPath: string } | { ok: false; reason: string } {
  try {
    const lim = validateBudget(spec);
    const norm = normCg(cgroupPath);
    failIf(!isValidScopeCg(norm, spec.unit, spec.slice), `cgroup ${cgroupPath} outside ${spec.slice}/${spec.unit}`);
    failIf(!isValidScopeCg(norm, spec.unit, spec.slice, spec.centralCgroup), `scope cgroup ${norm} inside central`);
    const root = deps.cgroupRoot ?? "/sys/fs/cgroup";
    for (const k of PROP_KEYS) {
      if (spec.properties[k] !== undefined) {
        const fail = checkProp(k, lim[k], root, norm, deps);
        failIf(fail !== undefined, fail ?? "");
      }
    }
    return { ok: true, cgroupPath: norm };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}
/** Inspect transient user scope state, identity, runtime budget, and cgroup occupancy. */
export function inspectTransientScope(unit: string, deps: LaneScopeDeps = {}): ScopeInspection {
  checkText(unit, "unit", UNIT_RE);
  const show = [
    "--user", "show", unit, "-p", "LoadState", "-p", "ActiveState", "-p", "ControlGroup",
    "-p", "InvocationID", "-p", "RuntimeMaxUSec",
  ];
  const out = (deps.runSystemctl ?? ((a) => runCmd("systemctl", a, deps)))(show);
  if (out.error || out.status !== 0) {
    const reason = out.error?.message ?? (out.stderr.trim() || "show fail");
    return { ok: false, active: true, populated: true, reason };
  }
  const m = new Map(out.stdout.split(/\r?\n/).map((l) => l.split("=") as [string, string]).filter(([k]) => k));
  const state = (m.get("ActiveState") ?? "").trim();
  const cgPath = normCg(m.get("ControlGroup"));
  const invId = (m.get("InvocationID") ?? "").trim();
  const runtimeMaxMs = parseRuntimeMaxUSec(m.get("RuntimeMaxUSec") ?? "");
  const active = state !== "inactive" && state !== "failed";
  if (!state) {
    return { ok: false, active: true, populated: true, reason: "missing ActiveState" };
  }
  const base = {
    active, activeState: state, ...(cgPath ? { cgroupPath: cgPath } : {}), ...(invId ? { invocationId: invId } : {}),
    ...(runtimeMaxMs !== undefined ? { runtimeMaxMs } : {}),
  };
  if (!cgPath) {
    return { ok: true, ...base };
  }
  try {
    const ev = readCg(deps.cgroupRoot ?? "/sys/fs/cgroup", cgPath, "cgroup.events", deps);
    return { ok: true, ...base, populated: !/^populated\s+0$/m.test(ev) };
  } catch (err) {
    return { ok: false, ...base, reason: (err as Error).message };
  }
}
/** Verify recorded identity against inspected scope before stop and confirm cgroup populated=0 after stop. */
export function stopTransientScope(
  unit: string, target?: string | ScopeTarget, deps: LaneScopeDeps = {},
): ScopeStopResult {
  checkText(unit, "unit", UNIT_RE);
  const opts: ScopeTarget = typeof target === "string" ? { cgroupPath: target } : (target ?? {});
  const recInv = typeof opts.invocationId === "string" ? opts.invocationId.trim() : "";
  const recCg = normCg(opts.cgroupPath);
  if (!recInv || CTRL_RE.test(recInv)) {
    return { stopped: false, populatedZero: false, reason: "missing recorded invocationId" };
  }
  if (!isValidScopeCg(recCg, unit, opts.slice, opts.centralCgroup)) {
    return { stopped: false, populatedZero: false, reason: "missing or invalid recorded cgroupPath" };
  }
  const pre = inspectTransientScope(unit, deps);
  if (!pre.invocationId || pre.invocationId !== recInv || normCg(pre.cgroupPath) !== recCg) {
    return { stopped: false, populatedZero: false, reason: pre.reason ?? "pre-stop scope identity mismatch" };
  }
  const res = (deps.runSystemctl ?? ((a) => runCmd("systemctl", a, deps)))(["--user", "stop", unit]);
  if (res.error || res.status !== 0) {
    const reason = res.error?.message ?? (res.stderr.trim() || `stop ${res.status}`);
    return { stopped: false, populatedZero: false, reason };
  }
  const post = inspectTransientScope(unit, deps);
  const stoppedState = post.activeState === "inactive" || post.activeState === "failed";
  const idOk = post.ok && !post.active && stoppedState && post.invocationId === recInv && normCg(post.cgroupPath) === recCg;
  if (!idOk || post.populated !== false) {
    const msg = post.reason ?? (post.populated === false ? "post-stop identity mismatch" : "cgroup still populated");
    return { stopped: true, populatedZero: false, invocationId: recInv, cgroupPath: recCg, reason: msg };
  }
  return { stopped: true, populatedZero: true, invocationId: recInv, cgroupPath: recCg };
}
function startViaDbus(
  req: StartTransientUnitReq, lim: Record<ScopePropertyKey, number>, deps: LaneScopeDeps,
): CommandOutput {
  if (deps.startTransientUnit) {
    return deps.startTransientUnit(req);
  }
  const entries: string[][] = [
    ["Slice", "s", req.slice], ["PIDs", "au", "1", String(req.pid)], ["MemoryHigh", "t", String(lim.MemoryHigh)],
    ["MemoryMax", "t", String(lim.MemoryMax)], ["TasksMax", "t", String(lim.TasksMax)],
    ["RuntimeMaxUSec", "t", String(req.runtimeLimitMs * 1_000)],
    ...(lim.MemorySwapMax >= 0 ? [["MemorySwapMax", "t", String(lim.MemorySwapMax)]] : []),
    ...(lim.CPUQuota > 0 ? [["CPUQuotaPerSecUSec", "t", String(Math.round(lim.CPUQuota * 10_000))]] : []),
    ...(lim.IOWeight > 0 ? [["IOWeight", "t", String(lim.IOWeight)]] : []),
    ...(req.nice !== undefined ? [["Nice", "i", String(req.nice)]] : []),
  ];
  return runCmd("busctl", [
    "--user", "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.systemd1.Manager",
    "StartTransientUnit", "ssa(sv)a(sa(sv))", req.unit, "fail", String(entries.length), ...entries.flat(), "0",
  ], deps);
}
type Tracked = {
  ch: ChildProcess; err?: Error; closed: boolean; code: number | null; sig: NodeJS.Signals | null; done: Promise<void>;
};
function track(ch: ChildProcess): Tracked {
  let doneRes!: () => void;
  const done = new Promise<void>((r) => {
    doneRes = r;
  });
  const t: Tracked = { ch, closed: false, code: null, sig: null, done };
  ch.once("error", (e) => {
    t.err = e;
    t.closed = true;
    doneRes();
  });
  ch.once("close", (c, s) => {
    t.code = c;
    t.sig = s;
    t.closed = true;
    doneRes();
  });
  return t;
}
type ScopeStart =
  | { ok: true; proc: Tracked; verifiedPath: string; invId: string }
  | Extract<ScopeRunResult, { ok: false }>;

/** Release the gate only after placement is verified. The caller owns stdin and supervision. */
export async function startVerifiedScope(
  spec: ScopeSpec, deps: LaneScopeDeps = {}, stdio: SpawnOptions["stdio"] = ["pipe", "pipe", "pipe"],
): Promise<ScopeStart> {
  if ((deps.platform ?? process.platform) !== "linux") {
    return { ok: false, code: "lane-isolation-unavailable", reason: "transient systemd scopes require Linux" };
  }
  const lim = validateBudget(spec);
  const gateArgs = ["-e", GATE_JS, "--", spec.command, ...spec.args];
  const sysArgs = buildTransientScopeArgs({ ...spec, command: process.execPath, args: gateArgs });
  const spawner = deps.spawn ?? spawn;
  const env = withUserRuntimeDir(spec.env ?? process.env, deps);
  const sOpts: SpawnOptions = { cwd: spec.cwd, env, shell: false, stdio };
  const waitPid = async (p: Tracked): Promise<void> => {
    const t = Date.now() + (deps.verifyTimeoutMs ?? 1_500);
    while (!p.err && !p.closed && p.ch.pid === undefined && Date.now() < t) {
      await delay(deps.pollIntervalMs ?? 5);
    }
  };
  let proc = track(spawner("systemd-run", sysArgs, sOpts));
  const launcher = proc.ch;
  let launcherStderr = "";
  // Read only once the launcher has exited: a verified lane must reach the caller with its stream untouched.
  const captureStderr = () => launcher.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    launcherStderr = (launcherStderr + chunk).slice(0, STDERR_CAPTURE_MAX);
  });
  launcher.once("exit", captureStderr);
  await waitPid(proc);
  if (spec.budget !== "fixed" && proc.err &&
      ((proc.err as NodeJS.ErrnoException).code === "ENOENT" || /\bENOENT\b/.test(proc.err.message))) {
    proc = track(spawner(process.execPath, gateArgs, sOpts));
    await waitPid(proc);
    if (proc.closed || !proc.ch.pid) {
      return { ok: false, code: "lane-isolation-unavailable", reason: proc.err?.message ?? "gate spawn failed" };
    }
    const req: StartTransientUnitReq = {
      unit: spec.unit, slice: spec.slice, properties: spec.properties, runtimeLimitMs: spec.runtimeLimitMs,
      pid: proc.ch.pid, ...(spec.nice !== undefined ? { nice: spec.nice } : {}),
    };
    const db = startViaDbus(req, lim, deps);
    if (db.error || db.status !== 0) {
      proc.ch.kill("SIGKILL");
      await Promise.race([proc.done, delay(200)]);
      return {
        ok: false, code: "lane-isolation-unavailable",
        reason: db.error?.message ?? (db.stderr.trim() || "StartTransientUnit failed"),
      };
    }
  }
  const vEnd = Date.now() + (deps.verifyTimeoutMs ?? 1_500);
  let verifiedPath: string | undefined;
  let invId: string | undefined;
  let lastCg: string | undefined;
  let lastInv: string | undefined;
  let lastReason = "verification timed out";
  while (!proc.closed) {
    if (proc.ch.pid && proc.ch.pid > 0) {
      try {
        const raw = deps.readProcCgroup
          ? deps.readProcCgroup(proc.ch.pid) : readFileSync(`/proc/${proc.ch.pid}/cgroup`, "utf8");
        const cgPath = normCg(raw.split(/\r?\n/).find((l) => l.startsWith("0::"))?.slice(3));
        const chk = cgPath ? verifyScopeCgroup(spec, cgPath, deps) : { ok: false as const, reason: "missing cgroup" };
        const insp = isValidScopeCg(cgPath, spec.unit, spec.slice, spec.centralCgroup)
          ? inspectTransientScope(spec.unit, deps) : undefined;
        if (insp?.invocationId && normCg(insp.cgroupPath) === cgPath) {
          lastCg = cgPath;
          lastInv = insp.invocationId;
        }
        const rtOk = spec.budget === "fixed" ||
          (insp?.runtimeMaxMs !== undefined && insp.runtimeMaxMs > 0 && insp.runtimeMaxMs <= spec.runtimeLimitMs);
        const cgMatch = insp !== undefined && normCg(insp.cgroupPath) === (chk.ok ? chk.cgroupPath : "");
        const stateActive = insp?.activeState === "active";
        if (chk.ok && insp?.ok && stateActive && insp.invocationId && cgMatch && rtOk) {
          verifiedPath = chk.cgroupPath;
          invId = insp.invocationId;
          break;
        }
        lastReason = !chk.ok
          ? chk.reason : !insp?.ok ? (insp?.reason ?? "scope inspection failed") : !stateActive
            ? `scope not active (${insp.activeState ?? "unknown"})` : !cgMatch ? "scope cgroup mismatch"
              : !insp.invocationId ? "missing scope invocationId" : "missing or excessive RuntimeMaxUSec";
      } catch (e) {
        lastReason = (e as Error).message;
      }
    }
    if (proc.closed || Date.now() >= vEnd) {
      break;
    }
    await delay(deps.pollIntervalMs ?? 10);
  }
  if (proc.closed) lastReason = proc.err?.message ?? "scope launcher exited before placement was verified";
  if (verifiedPath && invId && !proc.closed && deps.beforeRelease) {
    try {
      deps.beforeRelease({ cgroupPath: verifiedPath, invocationId: invId });
    } catch (error) {
      lastReason = `scope ownership update failed: ${String(error)}`;
      verifiedPath = undefined;
    }
  }
  if (!verifiedPath || !invId || proc.closed) {
    if (!proc.closed) {
      proc.ch.kill("SIGKILL");
    }
    await Promise.race([proc.done, delay(200)]);
    const stopResult: ScopeStopResult = lastCg && lastInv
      ? stopTransientScope(
          spec.unit,
          { cgroupPath: lastCg, slice: spec.slice, centralCgroup: spec.centralCgroup, invocationId: lastInv },
          deps,
        )
      : { stopped: false, populatedZero: false, reason: "unverified scope identity" };
    return {
      ok: false,
      code: spec.budget === "fixed" && lastInv && !stopResult.populatedZero
        ? "lane-termination-uncertain" : "lane-isolation-unavailable",
      reason: lastReason + describeLauncherStderr(launcherStderr, env), stopResult,
      ...(lastCg ? { cgroupPath: lastCg } : {}),
      ...(spec.budget === "fixed" && lastInv ? { invocationId: lastInv } : {}),
    };
  }
  launcher.off("exit", captureStderr);
  proc.ch.stdin?.on("error", () => {}); // The gate may exit before consuming the release.
  proc.ch.stdin?.write("GO\n");
  return { ok: true, proc, verifiedPath, invId };
}

/** Run a gated command to completion and verify teardown with a bounded wait. */
export async function runInTransientScope(spec: TransientScopeSpec, deps: LaneScopeDeps = {}): Promise<ScopeRunResult> {
  const started = await startVerifiedScope(spec, deps, ["pipe", "inherit", "inherit"]);
  if (!started.ok) return started;
  const { proc, verifiedPath, invId } = started;
  proc.ch.stdin?.end();
  let timedOut = false;
  await new Promise<void>((res) => {
    const timer = setTimeout(() => {
      timedOut = true;
      proc.ch.kill("SIGKILL");
      res();
    }, spec.runtimeLimitMs);
    void proc.done.then(() => {
      clearTimeout(timer);
      res();
    });
  });
  await Promise.race([proc.done, delay(200)]);
  const stopResult = stopTransientScope(
    spec.unit,
    { cgroupPath: verifiedPath, slice: spec.slice, centralCgroup: spec.centralCgroup, invocationId: invId },
    deps,
  );
  const meta = {
    stopResult, cgroupPath: verifiedPath, invocationId: invId, exitCode: proc.code, signal: proc.sig,
    ...(timedOut ? { timedOut: true } : {}),
  };
  if (!stopResult.stopped || !stopResult.populatedZero) {
    return {
      ok: false, code: "lane-termination-uncertain", reason: stopResult.reason ?? "termination unverified", ...meta,
    };
  }
  if (timedOut) {
    const reason = `runtimeLimitMs exceeded (${spec.runtimeLimitMs})`;
    return { ok: false, code: "lane-isolation-unavailable", reason, ...meta };
  }
  return { ok: true, unit: spec.unit, slice: spec.slice, ...meta };
}

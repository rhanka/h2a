import { basename, isAbsolute, join, resolve } from "node:path";
import { compileAgyCageSecretMasks, resolveAgyCageFacts, type AgyCageMaskFacts, type AgyCageMaskRequest } from "./agy-cage-masks.js";
import { isPathUnderPrefix, resolveHomeDir } from "./onboarding-core.js";
import { isSystemTempPath } from "./scoped-temp.mjs";

/** Closed writable inventory (ARCH §5.2), relative to the resolved home. Nothing else is ever bound read-write. */
export const AGY_CAGE_WRITABLE_CACHES = [".npm", ".cache/sentropic-probe", ".cache/ms-playwright", ".config/antigravity", ".gemini/antigravity-cli"] as const;

export type AgyCageMountRefusalCode = "agy-cage-mount-request-invalid" | "agy-cage-private-tmp-refused" | "agy-cage-mask-policy-missing" | "agy-cage-hooks-unqualified" | "agy-cage-alias-conflict";
export interface AgyCageMountRequest {
  readonly worktree: string; readonly repositoryRoots?: readonly string[]; readonly runTmp: string; readonly command: { readonly file: string; readonly args: readonly string[] };
  readonly hooks?: { readonly path: string; readonly sha256: string }; readonly readMasks?: readonly string[]; readonly stateMasks?: readonly string[]; readonly env?: Readonly<Record<string, string | undefined>>; readonly uid?: number; }
export type AgyCageMountPlan =
  | { readonly ok: true; readonly argv: readonly string[]; readonly env: Record<string, string>; readonly worktree: string; readonly runTmp: string }
  | { readonly ok: false; readonly code: AgyCageMountRefusalCode; readonly reason: string; readonly exitCode: number };

const REQUEST_KEYS = new Set(["worktree", "repositoryRoots", "runTmp", "command", "hooks", "readMasks", "stateMasks", "env", "uid"]);
const BASE_MOUNTS = ["--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev"];
const PRIVATE_TMP_ENV = ["--setenv", "TMPDIR", "/tmp", "--setenv", "TMP", "/tmp", "--setenv", "TEMP", "/tmp"];
const refuse = (code: AgyCageMountRefusalCode, reason: string): Extract<AgyCageMountPlan, { ok: false }> => ({ ok: false, code, reason, exitCode: 97 });

/** Resolved mandatory state overlays (ARCH §5.3); they stay masked even when the directory does not exist yet. */
export function agyCageStateMaskTargets(home: string, env: Readonly<Record<string, string | undefined>> = process.env, uid = process.getuid?.()): string[] {
  const runtime = env["XDG_RUNTIME_DIR"], runtimeDir = runtime && isAbsolute(runtime) ? runtime : uid === undefined ? undefined : `/run/user/${uid}`;
  const xdg = (key: string, fallback: string) => { const value = env[key]; return value && isAbsolute(value) ? value : fallback; };
  return [
    ...(runtimeDir === undefined ? [] : [join(runtimeDir, "h2a-nt")]),
    join(xdg("XDG_CONFIG_HOME", join(home, ".config")), "sentropic", "h2a"),
    join(xdg("XDG_STATE_HOME", join(home, ".local", "state")), "h2a"),
    join(home, ".npm-global/lib/node_modules/@sentropic"),
    join(home, "h2a-workspace/.h2a"),
  ];
}

/** Compile the ordered bubblewrap argument vector; callers cannot add, remove or reorder a mount. */
export function buildAgyCageMountPlan(request: AgyCageMountRequest, maskFacts: AgyCageMaskFacts = {}): AgyCageMountPlan {
  if (typeof request !== "object" || request === null || Object.keys(request).some((key) => !REQUEST_KEYS.has(key))) return refuse("agy-cage-mount-request-invalid", "the cage compiles its own mounts; caller-supplied mount arguments are refused");
  const facts = resolveAgyCageFacts(maskFacts), env = request.env ?? process.env, home = resolveHomeDir(env), command = request.command, runTmp = request.runTmp;
  const canonical = (path: unknown): path is string => typeof path === "string" && isAbsolute(path) && facts.real(path) === path;
  if (!canonical(request.worktree) || !(request.repositoryRoots ?? []).every(canonical)) return refuse("agy-cage-mount-request-invalid", `the lane worktree must be a canonical absolute directory: ${String(request.worktree)}`);
  if (!command || !isAbsolute(command.file) || basename(command.file) !== "agy" || !Array.isArray(command.args) || !command.args.every((arg) => typeof arg === "string")) return refuse("agy-cage-mount-request-invalid", "the cage runs the fixed agy executable only");
  if (!canonical(runTmp) || runTmp === "/" || runTmp === home || isSystemTempPath(runTmp) || ((facts.mode(runTmp) ?? 0o077) & 0o077) !== 0) return refuse("agy-cage-private-tmp-refused", `the private /tmp must be a canonical 0700 directory outside the host temp: ${String(runTmp)}`);
  const secretRequest: AgyCageMaskRequest = {
    home, worktree: request.worktree, env, ...(request.repositoryRoots ? { repositoryRoots: request.repositoryRoots } : {}),
    ...(request.readMasks ? { readMasks: request.readMasks } : {}), ...(request.hooks ? { hooks: request.hooks } : {}),
  };
  const secrets = compileAgyCageSecretMasks(secretRequest, maskFacts);
  if (!secrets.ok) return { ok: false, code: secrets.code, reason: secrets.reason, exitCode: secrets.exitCode };
  const writable = [
    { source: request.worktree, target: request.worktree },
    ...AGY_CAGE_WRITABLE_CACHES.map((cache) => join(home, cache)).filter((path) => facts.exists(path) && facts.isDir(path)).map((path) => ({ source: path, target: path })),
  ];
  const states = [...agyCageStateMaskTargets(home, env, request.uid), ...(request.stateMasks ?? [])], masked = [...states, ...secrets.masks.map((mask) => mask.target)];
  const targets = [...writable.map((bind) => bind.target), "/tmp", ...masked];
  if (new Set(targets).size !== targets.length) return refuse("agy-cage-alias-conflict", "two mounts target the same path");
  if (!masked.every((target) => isAbsolute(target) && resolve(target) === target)) return refuse("agy-cage-alias-conflict", "a mount target is not its own canonical spelling");
  if (writable.some((bind) => masked.some((target) => isPathUnderPrefix(bind.target, target)))) return refuse("agy-cage-alias-conflict", "a writable grant would be swallowed by a mask");
  if ([command.file, secrets.hooks.source].some((path) => masked.some((target) => isPathUnderPrefix(path, target)))) return refuse("agy-cage-alias-conflict", "the executable or the hooks would hide behind a masked runtime installation");
  return {
    ok: true, worktree: request.worktree, runTmp, env: secrets.env,
    argv: [
      ...BASE_MOUNTS, "--bind", runTmp, "/tmp", ...PRIVATE_TMP_ENV, "--unshare-pid", "--proc", "/proc",
      ...writable.flatMap((bind) => ["--bind", bind.source, bind.target]),
      ...states.flatMap((target) => ["--tmpfs", target]),
      "--ro-bind", secrets.hooks.source, secrets.hooks.target,
      ...secrets.masks.flatMap((mask) => (mask.kind === "tmpfs" ? ["--tmpfs", mask.target] : ["--ro-bind", "/dev/null", mask.target])),
      "--", command.file, ...command.args,
    ],
  };
}

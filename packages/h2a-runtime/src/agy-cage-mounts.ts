import { basename, isAbsolute, join, resolve } from "node:path";
import { compileAgyCageSecretMasks, resolveAgyCageFacts, type AgyCageMaskFacts, type AgyCageMaskRefusalCode, type AgyCageMaskRequest } from "./agy-cage-masks.js";
import { isPathUnderPrefix, resolveHomeDir } from "./onboarding-core.js";
import { isSystemTempPath } from "./scoped-temp.mjs";

/** Closed writable inventory (ARCH §5.2), relative to the resolved home. Nothing else is ever bound read-write. */
export const AGY_CAGE_WRITABLE_CACHES = [".npm", ".cache/sentropic-probe", ".cache/ms-playwright", ".config/antigravity", ".gemini/antigravity-cli"] as const;

export type AgyCageMountRefusalCode = "agy-cage-mount-request-invalid" | "agy-cage-private-tmp-refused" | AgyCageMaskRefusalCode;
export interface AgyCageMountRequest extends Omit<AgyCageMaskRequest, "home"> {
  readonly runTmp: string; readonly command: { readonly file: string; readonly args: readonly string[] }; readonly stateMasks?: readonly string[]; readonly uid?: number; }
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
    ...(runtimeDir === undefined ? [] : [join(runtimeDir, "h2a-nt"), join(runtimeDir, "h2a-mcp-central")]),
    join(xdg("XDG_CONFIG_HOME", join(home, ".config")), "sentropic", "h2a"),
    join(xdg("XDG_STATE_HOME", join(home, ".local", "state")), "h2a"),
    join(home, ".npm-global/lib/node_modules/@sentropic"),
    join(home, "h2a-workspace/.h2a"),
  ];
}

/** Compile the ordered bubblewrap argument vector; callers cannot add, remove or reorder a mount. */
export function buildAgyCageMountPlan(request: AgyCageMountRequest, maskFacts: AgyCageMaskFacts = {}): AgyCageMountPlan {
  if (typeof request !== "object" || request === null || Object.keys(request).some((key) => !REQUEST_KEYS.has(key))) return refuse("agy-cage-mount-request-invalid", "the cage compiles its own mounts; caller-supplied mount arguments are refused");
  try {
    const { worktree, runTmp, command, env = process.env } = request, facts = resolveAgyCageFacts(maskFacts), home = resolveHomeDir(env);
    const writableDir = (path: string) => isAbsolute(path) && path !== "/" && !isSystemTempPath(path) && facts.real(path) === path && facts.isDir(path)
      && ![home, ...(request.repositoryRoots ?? [])].some((root) => isPathUnderPrefix(root, path));
    if (!writableDir(worktree)) return refuse("agy-cage-mount-request-invalid", "expected a dedicated canonical worktree directory");
    if (!writableDir(runTmp) || ((facts.mode(runTmp) ?? 0) & 0o7777) !== 0o700) return refuse("agy-cage-private-tmp-refused", "expected a private 0700 directory outside host temp");
    if (!command || !isAbsolute(command.file) || resolve(command.file) !== command.file || basename(command.file) !== "agy" ||
        !Array.isArray(command.args) || !command.args.every((arg) => typeof arg === "string")) return refuse("agy-cage-mount-request-invalid", "expected the fixed agy executable and string arguments");
    const executable = facts.real(command.file);
    if (!executable) return refuse("agy-cage-mount-request-invalid", "cannot resolve the agy executable");
    const secrets = compileAgyCageSecretMasks({ ...request, home, env }, maskFacts);
    if (!secrets.ok) return secrets;
    const { hooks, masks } = secrets, caches = AGY_CAGE_WRITABLE_CACHES.map((cache) => join(home, cache)).filter(facts.exists);
    if (!caches.every(writableDir)) return refuse("agy-cage-alias-conflict", "writable cache is not a canonical directory");
    const writable = [worktree, ...caches];
    if ([runTmp, ...writable].some((root) => isPathUnderPrefix(hooks.source, root))) return refuse("agy-cage-hooks-unqualified", "hooks source is writable");
    const states = [...agyCageStateMaskTargets(home, env, request.uid), ...(request.stateMasks ?? [])], masked = [...states, ...masks.map((mask) => mask.target)];
    const targets = ["/", "/dev", "/proc", "/tmp", ...writable, hooks.target, ...masked];
    if (new Set(targets).size !== targets.length) return refuse("agy-cage-alias-conflict", "two mounts target the same path");
    if (!states.every((path) => isAbsolute(path) && resolve(path) === path && (!facts.exists(path) || facts.real(path) === path))) return refuse("agy-cage-alias-conflict", "noncanonical state mask");
    const required = [...writable, command.file, executable, hooks.source, hooks.target];
    if (required.some((path) => masked.some((target) => isPathUnderPrefix(path, target)))) return refuse("agy-cage-alias-conflict", "a mask hides a required path");
    return {
      ok: true, worktree, runTmp, env: secrets.env,
      argv: [
        ...BASE_MOUNTS, "--bind", runTmp, "/tmp", ...PRIVATE_TMP_ENV, "--unshare-pid", "--proc", "/proc",
        ...writable.flatMap((path) => ["--bind", path, path]),
        ...states.flatMap((target) => ["--tmpfs", target]),
        "--ro-bind", hooks.source, hooks.target,
        ...masks.flatMap(({ kind, target }) => kind === "tmpfs" ? ["--tmpfs", target] : ["--ro-bind", "/dev/null", target]),
        "--", command.file, ...command.args,
      ],
    };
  } catch { return refuse("agy-cage-mount-request-invalid", "cannot resolve the requested mount paths"); }
}

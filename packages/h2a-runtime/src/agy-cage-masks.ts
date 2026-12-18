import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isPathUnderPrefix, safeRealpath } from "./onboarding-core.js";
import { isSystemTempPath } from "./scoped-temp.mjs";

/** Wrapper-compatible refusal: iso-secrets.sh exits 97 when no secret mask can be applied (ARCH §7). */
export const AGY_CAGE_MASK_REFUSAL_EXIT = 97;
export const AGY_CAGE_ENV_ALLOW = ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "PATH", "SHELL", "TERM", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"] as const;

export type AgyCageMaskRefusalCode = "agy-cage-mask-policy-missing" | "agy-cage-hooks-unqualified" | "agy-cage-alias-conflict";
export type AgyCageMaskEntry = { readonly kind: "tmpfs" | "dev-null"; readonly target: string };
export type AgyCageMaskFacts = {
  readonly exists?: (path: string) => boolean; readonly isDirectory?: (path: string) => boolean; readonly listDirectory?: (path: string) => readonly string[];
  readonly sha256?: (path: string) => string | undefined; readonly realpath?: (path: string) => string | undefined; readonly mode?: (path: string) => number | undefined; };
export interface AgyCageMaskRequest {
  readonly home: string; readonly worktree: string; readonly repositoryRoots?: readonly string[]; readonly readMasks?: readonly string[];
  readonly hooks?: { readonly path: string; readonly sha256: string }; readonly env?: Readonly<Record<string, string | undefined>>; }
export type AgyCageSecretMasks = { readonly ok: true; readonly masks: readonly AgyCageMaskEntry[]; readonly hooks: { readonly source: string; readonly target: string }; readonly env: Record<string, string> }
  | { readonly ok: false; readonly code: AgyCageMaskRefusalCode; readonly reason: string; readonly exitCode: number };
export type AgyCageFacts = ReturnType<typeof resolveAgyCageFacts>;

const SECRET_ENV_RE = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|AUTH|SESSION|COOKIE|DOCKER|GITHUB|^GH_/i;
const DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const attempt = <T>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };
const refuse = (code: AgyCageMaskRefusalCode, reason: string): AgyCageSecretMasks => ({ ok: false, code, reason, exitCode: AGY_CAGE_MASK_REFUSAL_EXIT });

export const resolveAgyCageFacts = (facts: AgyCageMaskFacts = {}) => ({
  // Only ENOENT means an optional directory is absent. Other probe failures must reach the compiler.
  exists: facts.exists ?? ((path: string) => !!lstatSync(path, { throwIfNoEntry: false })),
  isDir: facts.isDirectory ?? ((path: string) => lstatSync(path).isDirectory()),
  list: facts.listDirectory ?? ((path: string) => readdirSync(path)),
  sha256: facts.sha256 ?? ((path: string) => attempt(() => createHash("sha256").update(readFileSync(path)).digest("hex"))),
  real: facts.realpath ?? safeRealpath,
  mode: facts.mode ?? ((path: string) => attempt(() => lstatSync(path).mode)),
});

/** ARCH §5.4: the cage starts from an allowlist, so inherited tokens and agent sockets never cross into it. */
export function agyCageEnv(env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of AGY_CAGE_ENV_ALLOW) { const value = env[key]; if (value !== undefined && value !== "" && !SECRET_ENV_RE.test(key)) out[key] = value; }
  return { ...out, TMPDIR: "/tmp", TMP: "/tmp", TEMP: "/tmp" };
}

function qualifyHooks(request: AgyCageMaskRequest, facts: AgyCageFacts): { source: string } | AgyCageSecretMasks {
  const hooks = request.hooks, digest = typeof hooks?.sha256 === "string" ? DIGEST_RE.exec(hooks.sha256) : null;
  if (!hooks || !isAbsolute(hooks.path) || !digest) return refuse("agy-cage-hooks-unqualified", "an owner-qualified hooks file and its configured digest are required");
  const source = facts.real(hooks.path);
  if (source !== hooks.path || isSystemTempPath(source)) return refuse("agy-cage-hooks-unqualified", `hooks source must be a canonical non-temporary path: ${hooks.path}`);
  if ([request.worktree, ...(request.repositoryRoots ?? [])].some((root) => isPathUnderPrefix(source, root))) return refuse("agy-cage-hooks-unqualified", `hooks source sits inside a lane-writable root: ${source}`);
  if (facts.sha256(source)?.toLowerCase() !== digest[1]?.toLowerCase()) return refuse("agy-cage-hooks-unqualified", `hooks digest mismatch: ${source}`);
  return { source };
}

/** Compile the secret masks and the hooks mount; any unresolved requirement refuses with exit 97. */
export function compileAgyCageSecretMasks(request: AgyCageMaskRequest, maskFacts: AgyCageMaskFacts = {}): AgyCageSecretMasks {
  try {
    const facts = resolveAgyCageFacts(maskFacts), hooks = qualifyHooks(request, facts);
    if ("ok" in hooks) return hooks;
    const masks: AgyCageMaskEntry[] = [], roots = [request.home, ...(request.repositoryRoots ?? []), request.worktree];
    const defaults = [".ssh", ".gnupg", ".config/gh"].map((name) => join(request.home, name)).filter(facts.exists);
    const files: string[] = [];
    for (const root of roots) {
      if (!isAbsolute(root) || root === "/" || facts.real(root) !== root || !facts.isDir(root)) return refuse("agy-cage-mask-policy-missing", `invalid discovery root: ${root}`);
      for (const name of [...facts.list(root)].sort()) if (name.startsWith(".env")) files.push(join(root, name));
    }
    for (const target of [...defaults, ...files, ...(request.readMasks ?? [])]) {
      if (target === "/") return refuse("agy-cage-alias-conflict", "cannot mask the filesystem root");
      if (!isAbsolute(target) || facts.real(target) !== target) return refuse("agy-cage-mask-policy-missing", `secret mask does not resolve canonically: ${target}`);
      const directory = facts.isDir(target);
      if (!directory && defaults.includes(target)) return refuse("agy-cage-mask-policy-missing", `expected a secret directory: ${target}`);
      masks.push({ kind: directory ? "tmpfs" : "dev-null", target });
    }
    if (!masks.length) return refuse("agy-cage-mask-policy-missing", "no secret mask could be discovered");
    return { ok: true, masks, hooks: { source: hooks.source, target: join(request.home, ".gemini/config/hooks.json") }, env: agyCageEnv(request.env) };
  } catch { return refuse("agy-cage-mask-policy-missing", "secret mask discovery failed"); }
}

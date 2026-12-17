import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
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
export type AgyCageFacts = {
  exists: (path: string) => boolean; isDir: (path: string) => boolean; list: (path: string) => readonly string[];
  sha256: (path: string) => string | undefined; real: (path: string) => string | undefined; mode: (path: string) => number | undefined; };

const SECRET_ENV_RE = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|AUTH|SESSION|COOKIE|DOCKER|GITHUB|^GH_/i;
const DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const attempt = <T>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };
const refuse = (code: AgyCageMaskRefusalCode, reason: string): AgyCageSecretMasks => ({ ok: false, code, reason, exitCode: AGY_CAGE_MASK_REFUSAL_EXIT });

export const resolveAgyCageFacts = (facts: AgyCageMaskFacts = {}): AgyCageFacts => ({
  exists: facts.exists ?? existsSync,
  isDir: facts.isDirectory ?? ((path) => attempt(() => lstatSync(path).isDirectory()) ?? false),
  list: facts.listDirectory ?? ((path) => attempt(() => readdirSync(path)) ?? []),
  sha256: facts.sha256 ?? ((path) => attempt(() => createHash("sha256").update(readFileSync(path)).digest("hex"))),
  real: facts.realpath ?? safeRealpath,
  mode: facts.mode ?? ((path) => attempt(() => lstatSync(path).mode)),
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
  const facts = resolveAgyCageFacts(maskFacts), hooks = qualifyHooks(request, facts);
  if ("ok" in hooks) return hooks;
  const masks: AgyCageMaskEntry[] = [];
  const overlay = (target: string) => { if (facts.isDir(target)) masks.push({ kind: "tmpfs", target }); };
  const hide = (target: string) => { if (facts.exists(target) && !facts.isDir(target)) masks.push({ kind: "dev-null", target }); };
  for (const name of [".ssh", ".gnupg", join(".config", "gh")]) overlay(join(request.home, name));
  // A worktree .env is no more readable than the host's, so the lane's own secret files are masked too.
  for (const root of [request.home, ...(request.repositoryRoots ?? []), request.worktree]) {
    for (const name of [...facts.list(root)].sort()) if (name.startsWith(".env")) hide(join(root, name));
  }
  for (const path of request.readMasks ?? []) {
    if (!isAbsolute(path) || !facts.exists(path)) return refuse("agy-cage-mask-policy-missing", `configured read mask does not resolve: ${path}`);
    (facts.isDir(path) ? overlay : hide)(path);
  }
  if (masks.length === 0) return refuse("agy-cage-mask-policy-missing", "no secret mask could be discovered");
  return { ok: true, masks, hooks: { source: hooks.source, target: join(request.home, ".gemini/config/hooks.json") }, env: agyCageEnv(request.env) };
}

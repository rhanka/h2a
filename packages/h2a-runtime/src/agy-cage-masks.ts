import { isAbsolute, join } from "node:path";

/** Wrapper-compatible refusal: iso-secrets.sh exits 97 when no secret mask can be applied (ARCH §7). */
export const AGY_CAGE_MASK_REFUSAL_EXIT = 97;
export const AGY_CAGE_HOOKS_TARGET = ".gemini/config/hooks.json";
export const AGY_CAGE_ENV_ALLOW = [
  "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "PATH", "SHELL", "TERM",
  "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
] as const;

export type AgyCageMaskRefusalCode =
  | "agy-cage-mask-policy-missing"
  | "agy-cage-hooks-unqualified"
  | "agy-cage-alias-conflict";

export type AgyCageMaskEntry = { readonly kind: "tmpfs" | "dev-null"; readonly target: string };

export type AgyCageMaskFacts = {
  readonly exists?: (path: string) => boolean;
  readonly isDirectory?: (path: string) => boolean;
  readonly listDirectory?: (path: string) => readonly string[];
  readonly sha256?: (path: string) => string | undefined;
  readonly realpath?: (path: string) => string | undefined;
  readonly mode?: (path: string) => number | undefined;
};

export interface AgyCageMaskRequest {
  readonly home: string;
  readonly worktree: string;
  readonly repositoryRoots?: readonly string[];
  readonly readMasks?: readonly string[];
  readonly hooks?: { readonly path: string; readonly sha256: string };
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export type AgyCageSecretMasks =
  | {
      readonly ok: true;
      readonly masks: readonly AgyCageMaskEntry[];
      readonly hooks: { readonly source: string; readonly target: string };
      readonly env: Record<string, string>;
    }
  | { readonly ok: false; readonly code: AgyCageMaskRefusalCode; readonly reason: string; readonly exitCode: number };

const unimplemented = (): never => {
  throw new Error("AGY-CAGE-01 C4 cage is not implemented yet");
};

/** Allowlisted environment: inherited tokens, credential helpers and agent sockets never enter the cage. */
export function agyCageEnv(env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  void env;
  return unimplemented();
}

/** Compile the secret masks and the hooks mount; any unresolved requirement refuses with exit 97. */
export function compileAgyCageSecretMasks(request: AgyCageMaskRequest, facts: AgyCageMaskFacts = {}): AgyCageSecretMasks {
  void request;
  void facts;
  void isAbsolute;
  void join;
  return unimplemented();
}

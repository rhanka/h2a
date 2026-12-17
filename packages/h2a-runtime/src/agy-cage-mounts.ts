import { isAbsolute, join } from "node:path";
import type { AgyCageMaskFacts } from "./agy-cage-masks.js";

/** Closed writable inventory (ARCH §5.2), relative to the resolved home. Nothing else is ever bound read-write. */
export const AGY_CAGE_WRITABLE_CACHES = [
  ".npm",
  ".cache/sentropic-probe",
  ".cache/ms-playwright",
  ".config/antigravity",
  ".gemini/antigravity-cli",
] as const;

export type AgyCageMountRefusalCode =
  | "agy-cage-mount-request-invalid"
  | "agy-cage-private-tmp-refused"
  | "agy-cage-mask-policy-missing"
  | "agy-cage-hooks-unqualified"
  | "agy-cage-alias-conflict";

export interface AgyCageMountRequest {
  readonly worktree: string;
  readonly repositoryRoots?: readonly string[];
  readonly runTmp: string;
  readonly command: { readonly file: string; readonly args: readonly string[] };
  readonly hooks?: { readonly path: string; readonly sha256: string };
  readonly readMasks?: readonly string[];
  readonly stateMasks?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly uid?: number;
}

export type AgyCageMountPlan =
  | {
      readonly ok: true;
      readonly argv: readonly string[];
      readonly env: Record<string, string>;
      readonly worktree: string;
      readonly runTmp: string;
    }
  | { readonly ok: false; readonly code: AgyCageMountRefusalCode; readonly reason: string; readonly exitCode: number };

const unimplemented = (): never => {
  throw new Error("AGY-CAGE-01 C4 cage is not implemented yet");
};

/** Resolved mandatory state overlays (ARCH §5.3); they stay masked even when the directory does not exist yet. */
export function agyCageStateMaskTargets(
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  uid: number | undefined = process.getuid?.(),
): string[] {
  void home;
  void env;
  void uid;
  void isAbsolute;
  void join;
  return unimplemented();
}

/** Compile the ordered bubblewrap argument vector; callers cannot add, remove or reorder a mount. */
export function buildAgyCageMountPlan(request: AgyCageMountRequest, facts: AgyCageMaskFacts = {}): AgyCageMountPlan {
  void request;
  void facts;
  void isAbsolute;
  return unimplemented();
}

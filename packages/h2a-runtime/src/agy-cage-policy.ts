export const AGY_CAGE_BACKEND = "agy-cage-v1" as const;
export const AGY_CAGE_MODELS = ["gemini-4-hydrogen-high", "gemini-4-neon-high"] as const;
export type AgyCageModel = (typeof AGY_CAGE_MODELS)[number];

export type AgyCagePolicyRefusalCode =
  | "agy-cage-disabled"
  | "agy-cage-unsupported-selector"
  | "agy-cage-unsupported-model"
  | "agy-cage-main-checkout-refused"
  | "agy-cage-foreign-worktree-refused";

export interface AgyCagePolicyRequest {
  readonly profile: string;
  readonly activity: string;
  readonly headless: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly laneName: string;
  readonly brief: string;
  readonly conductor: string;
  readonly worktree: string;
}

export interface AgyCageWorktreeFacts {
  readonly worktree: string;
  readonly repoRoot: string;
  readonly gitCommonDir: string;
  readonly conductorCommonDir: string;
  readonly isMainCheckout: boolean;
  readonly isLinkedWorktree: boolean;
}

export interface AgyCagePolicyDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly operatorConfig?: unknown;
  readonly ownerUid?: number;
  readonly laneWritableRoots?: readonly string[];
  readonly conductorRepo?: string;
  readonly registeredWorktrees?: ReadonlySet<string> | readonly string[];
  readonly inspectWorktree?: (worktree: string, conductorRepo: string) => AgyCageWorktreeFacts | undefined;
}

export type AgyCagePolicyDecision =
  | {
      readonly allowed: true;
      readonly backend: typeof AGY_CAGE_BACKEND;
      readonly model: AgyCageModel;
      readonly conductor: string;
      readonly laneName: string;
      readonly brief: string;
      readonly worktree: string;
      readonly repoRoot: string;
      readonly gitCommonDir: string;
    }
  | {
      readonly allowed: false;
      readonly code: AgyCagePolicyRefusalCode;
      readonly reason: string;
    };

export function resolveAgyCageModel(_model?: string, _effort?: string): AgyCageModel | undefined {
  return undefined;
}

export function evaluateAgyCagePolicy(
  request: AgyCagePolicyRequest,
  _deps: AgyCagePolicyDeps = {},
): AgyCagePolicyDecision {
  return {
    allowed: true,
    backend: AGY_CAGE_BACKEND,
    model: "gemini-4-hydrogen-high",
    conductor: request.conductor,
    laneName: request.laneName,
    brief: request.brief,
    worktree: request.worktree,
    repoRoot: request.worktree,
    gitCommonDir: `${request.worktree}/.git`,
  };
}

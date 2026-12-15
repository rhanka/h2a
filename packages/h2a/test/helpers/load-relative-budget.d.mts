// Types for load-relative-budget.mjs, so TypeScript test suites (for example
// packages/track) can import the shared test helper across packages.

export interface LoadContext {
  loadavg1: number | null;
  cpuCount: number | null;
  ratio: number | null;
  loadFactor: number;
  maxFactor: number;
}

export interface LoadRelativeBudget {
  baseMs: number;
  budgetMs: number;
  ceilingMs: number;
  loadFactor: number;
  ratio: number | null;
  loadavg1: number | null;
  cpuCount: number | null;
  maxFactor: number;
}

export interface LoadMeasurement {
  loadavg1?: unknown;
  cpuCount?: unknown;
}

export type LoadSource = () => LoadMeasurement | null | undefined;

export declare const DEFAULT_MAX_LOAD_FACTOR: 2;

export declare function resolveLoadContext(options?: {
  loadSource?: LoadSource;
  maxFactor?: number;
}): LoadContext;

export declare function loadRelativeBudget(baseMs: number, options?: {
  context?: LoadContext;
  loadSource?: LoadSource;
  maxFactor?: number;
}): LoadRelativeBudget;

export declare function formatBudgetDiagnostics(budget: LoadRelativeBudget): string;

export declare function assertWithinBudget(
  elapsedMs: number,
  budget: LoadRelativeBudget,
  label?: string
): LoadRelativeBudget;

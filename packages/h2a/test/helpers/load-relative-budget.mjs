// Load-relative wall-clock budgets for tests (#958 follow-up).
//
// Several tests assert a fixed wall-clock budget that a healthy run can
// exceed on a loaded shared CI runner (rotating #958 failures). This helper
// scales such a budget by the machine load, mirroring the production F4
// pattern in packages/h2a/src/runtime/handover/admission.js
// (`resolvePingPolicy`): factor = base x max(1, loadavg1/cpuCount), with a
// hard ceiling. The ceiling factor defaults to 2, so a run that is 3x slower
// than the base budget still fails at any load: the ceiling loosens a budget
// for a loaded host, it never buys unlimited time.
//
// Guarantees:
// - the base budget never decreases (factor >= 1, unknown load => factor 1);
// - at load factor 1 the budget is exactly the base, as strict as a fixed
//   assertion on that base;
// - the computed budget is printed in the assertion message, so a CI log
//   shows the base, the factor and the ceiling behind every verdict.
import assert from 'node:assert/strict';
import os from 'node:os';

export const DEFAULT_MAX_LOAD_FACTOR = 2;

function defaultLoadSource() {
  let loadavg1;
  try {
    loadavg1 = os.loadavg?.()[0];
  } catch {
    loadavg1 = undefined;
  }
  const cpuCount = os.availableParallelism?.() ?? os.cpus?.().length;
  return { loadavg1, cpuCount };
}

function checkedMaxFactor(maxFactor) {
  if (!Number.isFinite(maxFactor) || maxFactor < 1 || maxFactor > DEFAULT_MAX_LOAD_FACTOR) {
    throw new RangeError(
      `maxFactor must be a finite number between 1 and ${DEFAULT_MAX_LOAD_FACTOR} (the ceiling), got ${maxFactor}`
    );
  }
  return maxFactor;
}

/**
 * Resolve one load snapshot: the 1-minute load average against the CPU count
 * it is measured on, the raw ratio, and the capped scale factor. A missing or
 * invalid measurement yields factor 1 (the base budget stands; never guess).
 * `loadSource` is injectable for tests, as in `resolvePingPolicy`.
 */
export function resolveLoadContext({ loadSource = defaultLoadSource, maxFactor = DEFAULT_MAX_LOAD_FACTOR } = {}) {
  const ceilingFactor = checkedMaxFactor(maxFactor);
  let measured;
  try {
    measured = loadSource();
  } catch {
    measured = undefined;
  }
  const loadavg1 = measured && Number.isFinite(measured.loadavg1) && measured.loadavg1 >= 0
    ? measured.loadavg1
    : null;
  const cpuCount = measured && Number.isSafeInteger(measured.cpuCount) && measured.cpuCount > 0
    ? measured.cpuCount
    : null;
  const ratio = loadavg1 === null || cpuCount === null ? null : loadavg1 / cpuCount;
  const uncapped = ratio === null ? 1 : Math.max(1, ratio);
  return { loadavg1, cpuCount, ratio, loadFactor: Math.min(ceilingFactor, uncapped), maxFactor: ceilingFactor };
}

function contextOf({ context, loadSource, maxFactor }) {
  if (context !== undefined) {
    assert.ok(context && Number.isFinite(context.loadFactor) && context.loadFactor >= 1,
      'context must come from resolveLoadContext()');
    return {
      loadavg1: context.loadavg1 ?? null,
      cpuCount: context.cpuCount ?? null,
      ratio: context.ratio ?? null,
      loadFactor: context.loadFactor,
      maxFactor: checkedMaxFactor(context.maxFactor ?? maxFactor),
    };
  }
  return resolveLoadContext({ ...(loadSource ? { loadSource } : {}), maxFactor });
}

/**
 * The load-relative budget for one base wall-clock allowance. Pass a shared
 * `context` (one `resolveLoadContext()` snapshot) when several budgets in one
 * test must scale coherently. Returns the full computation so assertion
 * messages can print it.
 */
export function loadRelativeBudget(baseMs, { context, loadSource, maxFactor = DEFAULT_MAX_LOAD_FACTOR } = {}) {
  if (!Number.isSafeInteger(baseMs) || baseMs <= 0) {
    throw new RangeError(`base budget must be a positive safe-integer number of milliseconds, got ${baseMs}`);
  }
  const ctx = contextOf({ context, loadSource, maxFactor });
  const ceilingMs = Math.round(baseMs * ctx.maxFactor);
  const budgetMs = ctx.loadFactor === 1
    ? baseMs
    : Math.min(ceilingMs, Math.round(baseMs * ctx.loadFactor));
  return {
    baseMs,
    budgetMs,
    ceilingMs,
    loadFactor: ctx.loadFactor,
    ratio: ctx.ratio,
    loadavg1: ctx.loadavg1,
    cpuCount: ctx.cpuCount,
    maxFactor: ctx.maxFactor,
  };
}

function twoDecimals(value) {
  return Number.isFinite(value) ? value.toFixed(2) : 'unavailable';
}

/**
 * One-line diagnostics for a resolved budget: the computed budget, its base,
 * the load factor and ceiling, the load average it scaled from, and the
 * parallelism (cpuCount) that load average was measured against. Use it in
 * every failure message and in test names whose timeout is load-relative, so
 * a native runner timeout still reports the load snapshot behind the budget.
 */
export function formatBudgetDiagnostics(budget) {
  assert.ok(budget && Number.isFinite(budget.budgetMs) && Number.isFinite(budget.baseMs),
    'formatBudgetDiagnostics requires a budget from loadRelativeBudget()');
  const parallelism = budget.cpuCount ?? 'unavailable';
  return `budget ${budget.budgetMs}ms = base ${budget.baseMs}ms x loadFactor ${twoDecimals(budget.loadFactor)} ` +
    `(loadavg1=${twoDecimals(budget.loadavg1)}, cpuCount=${parallelism}, parallelism=${parallelism}, ` +
    `ratio=${twoDecimals(budget.ratio)}), ceiling ${budget.ceilingMs}ms ` +
    `(maxFactor=${twoDecimals(budget.maxFactor)})`;
}

/**
 * Assert `elapsedMs < budget.budgetMs` (strict, like the fixed assertions it
 * replaces). The failure message prints the computed budget behind the
 * verdict. Returns the budget info for tests that report it themselves.
 */
export function assertWithinBudget(elapsedMs, budget, label = 'elapsed wall-clock') {
  assert.ok(budget && Number.isFinite(budget.budgetMs) && Number.isFinite(budget.baseMs),
    'assertWithinBudget requires a budget from loadRelativeBudget()');
  assert.ok(
    elapsedMs < budget.budgetMs,
    `${label} must stay within the load-relative budget (took ${Number(elapsedMs).toFixed(1)}ms; ` +
    `${formatBudgetDiagnostics(budget)})`
  );
  return budget;
}

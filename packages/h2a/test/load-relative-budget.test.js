import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_MAX_LOAD_FACTOR,
  assertWithinBudget,
  loadRelativeBudget,
  resolveLoadContext
} from './helpers/load-relative-budget.mjs';

const at = (loadavg1, cpuCount) => () => ({ loadavg1, cpuCount });

test('load factor 1 keeps the base budget byte-for-byte', () => {
  // Idle host (ratio below 1) and the boundary ratio exactly 1 both leave a
  // fixed assertion untouched: the budget is the base, unchanged.
  for (const loadSource of [at(0, 4), at(2, 4), at(4, 4)]) {
    const budget = loadRelativeBudget(5_000, { loadSource });
    assert.equal(budget.budgetMs, 5_000);
    assert.equal(budget.loadFactor, 1);
    assert.equal(budget.baseMs, 5_000);
  }
});

test('the budget scales with loadavg1/cpuCount and never decreases', () => {
  const budget = loadRelativeBudget(5_000, { loadSource: at(6, 4) });
  assert.equal(budget.ratio, 1.5);
  assert.equal(budget.loadFactor, 1.5);
  assert.equal(budget.budgetMs, 7_500);
  assert.equal(budget.ceilingMs, 10_000);
});

test('the ceiling caps the budget so a 3x regression still fails', () => {
  assert.equal(DEFAULT_MAX_LOAD_FACTOR, 2);
  const budget = loadRelativeBudget(5_000, { loadSource: at(400, 4) });
  assert.equal(budget.loadFactor, 2);
  assert.equal(budget.budgetMs, 10_000);
  // Even on a saturated host, a render 3x slower than the base budget fails.
  assert.throws(() => assertWithinBudget(15_000, budget, 'render'), assert.AssertionError);
  assertWithinBudget(9_999, budget, 'render');
});

test('unknown or invalid load falls back to factor 1', () => {
  const sources = [
    () => undefined,
    () => null,
    () => { throw new Error('no /proc'); },
    at(Number.NaN, 4),
    at(-1, 4),
    at(8, 0),
    at(8, 1.5),
    at(8, undefined)
  ];
  for (const loadSource of sources) {
    const budget = loadRelativeBudget(5_000, { loadSource });
    assert.equal(budget.loadFactor, 1);
    assert.equal(budget.budgetMs, 5_000);
  }
});

test('a custom ceiling factor bounds the scaling', () => {
  const budget = loadRelativeBudget(5_000, { loadSource: at(40, 4), maxFactor: 1.5 });
  assert.equal(budget.loadFactor, 1.5);
  assert.equal(budget.budgetMs, 7_500);
  assert.equal(budget.ceilingMs, 7_500);
});

test('invalid base budgets and ceilings are rejected loudly', () => {
  for (const baseMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => loadRelativeBudget(baseMs, { loadSource: at(0, 4) }), RangeError);
  }
  for (const maxFactor of [0, 0.5, Number.NaN]) {
    assert.throws(() => loadRelativeBudget(5_000, { loadSource: at(0, 4), maxFactor }), RangeError);
    assert.throws(() => resolveLoadContext({ loadSource: at(0, 4), maxFactor }), RangeError);
  }
});

test('scaled budgets round to whole milliseconds', () => {
  const budget = loadRelativeBudget(1_001, { loadSource: at(6, 4) });
  assert.equal(budget.budgetMs, 1_502);
});

test('one shared context scales every budget in a test coherently', () => {
  const context = resolveLoadContext({ loadSource: at(12, 4) });
  assert.equal(context.loadFactor, 2);
  assert.equal(loadRelativeBudget(5_000, { context }).budgetMs, 10_000);
  assert.equal(loadRelativeBudget(10_000, { context }).budgetMs, 20_000);
  assert.equal(loadRelativeBudget(30_000, { context }).budgetMs, 60_000);
});

test('the assertion is strict and prints the computed budget on failure', () => {
  const budget = loadRelativeBudget(5_000, { loadSource: at(6, 4) });
  assert.equal(assertWithinBudget(7_499, budget, 'heavy render'), budget);
  // At the budget itself the assertion fails, exactly like `< base` did.
  assert.throws(() => assertWithinBudget(7_500, budget, 'heavy render'), assert.AssertionError);
  assert.throws(
    () => assertWithinBudget(8_000, budget, 'heavy render'),
    error => error instanceof assert.AssertionError
      && error.message.includes('heavy render must stay within the load-relative budget')
      && error.message.includes('took 8000.0ms')
      && error.message.includes('budget 7500ms = base 5000ms x loadFactor 1.50')
      && error.message.includes('loadavg1=6.00, cpuCount=4, ratio=1.50')
      && error.message.includes('ceiling 10000ms')
  );
});

test('at factor 1 the failure message prints the unscaled base budget', () => {
  const budget = loadRelativeBudget(5_000, { loadSource: at(1, 4) });
  assert.throws(
    () => assertWithinBudget(5_810, budget, 'heavy render'),
    error => error.message.includes('budget 5000ms = base 5000ms x loadFactor 1.00')
  );
});

test('the default load source resolves a bounded context on this host', () => {
  const budget = loadRelativeBudget(5_000);
  assert.ok(budget.loadFactor >= 1 && budget.loadFactor <= 2);
  assert.ok(budget.budgetMs >= 5_000 && budget.budgetMs <= 10_000);
  assert.equal(budget.ceilingMs, 10_000);
});

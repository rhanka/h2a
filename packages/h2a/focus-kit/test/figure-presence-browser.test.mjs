import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { withBrowser } from './evidence-harness.mjs';

// Proving test for oracle case 1 of RULING diagram-optional: a zero-diagram, one-table decision
// dossier renders with no console error, exactly one visible <table>, and no empty figure wrapper.
const template = () => JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));

const tableOnly = () => {
  const doc = template();
  doc.sections = doc.sections.filter(section => section.kind !== 'diagram');
  doc.schemaVersion = 2;
  doc.sources = [];
  doc.citations = [];
  doc.evidenceGroups = [];
  doc.annexes = [{
    id: 't-compare',
    title: 'Comparatif des options',
    summary: 'Comparatif du coût annuel des deux options retenues.',
    backRefs: [],
    blocks: [{
      kind: 'table',
      columns: ['Option', 'Coût annuel'],
      rows: [['Reprise interne', '12 400'], ['Prestataire', '31 000']],
    }],
  }];
  return doc;
};

test('a table-only decision dossier renders one table with no console error and no empty figure', async () => {
  assert.equal(chromium !== undefined, true);
  await withBrowser(tableOnly(), async ({ browser, url }) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, offline: true });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto(url);
    await page.getByRole('heading', { name: tableOnly().title }).waitFor();

    assert.deepEqual(errors, [], 'zero runtime or console errors');

    // The annex is a collapsed <details> by design; its blocks render on first open.
    const annex = page.locator('details').filter({ hasText: 'Comparatif des options' });
    assert.equal(await annex.count(), 1, 'the table annex is present');
    await annex.locator('summary').click();
    await page.waitForFunction(() => document.querySelectorAll('table').length > 0, null, { timeout: 5000 });

    const tables = page.locator('table');
    assert.equal(await tables.count(), 1, 'exactly one table figure');
    assert.equal(await tables.first().isVisible(), true, 'the table is visible');
    assert.match(await tables.first().innerText(), /Reprise interne/);

    // The renderer emits a diagram figure only through Canvas.svelte:7 (`data-focus-diagram`) and
    // draws inside `.focus-diagram-view` (Canvas.svelte:20-21). A table-only dossier renders neither.
    assert.equal(await page.locator('#app [data-focus-diagram]').count(), 0, 'no empty diagram figure is rendered');
    assert.equal(await page.locator('#app svg').count(), 0, 'no orphan svg is drawn');
    await page.close();
  });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assembleStandaloneDossier } from '@sentropic/design-system-elements/focus-kit';
import { buildFocusDossier, buildFocusReleaseBundle } from '../../dist/focus-build.js';

const readJson = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const svgSelector = '.st-dossier__diagramViewport > svg';
// Static DS drawings (renderDossierDiagramSvg at build time) in the h2a page.
const staticSvg = state => `.focus-diagram-${state === 'folded' ? 'fold' : 'expanded'} > .focus-diagram-view:visible > svg`;
const wrapArtifact = fragment => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body>${fragment}</body>`;

test('DS fold-diagram hides children and internal links and restores the expanded drawing', async () => {
  const doc = readJson('../dossier.template.json');
  doc.readability.glossary.push(
    { term: 'ERD', definition: 'Diagramme qui relie les tables de données.' },
    { term: 'PK', definition: 'Clé qui identifie chaque ligne de la table.' },
    { term: 'FK', definition: 'Clé qui désigne une ligne dans une autre table.' },
    { term: 'API', definition: 'Interface qui permet à deux logiciels de communiquer.' },
    { term: 'DB', definition: 'Ensemble organisé de données.' },
  );
  // DS 69769139, packages/elements/tests/browser/chromium-suite.mjs (fold-diagram).
  const fold = readJson('./fixtures/fold-diagram.section.json');
  const withInternalLink = structuredClone(fold);
  withInternalLink.id = withInternalLink.targetRef = 'fold-internal-link';
  const entity = { ...withInternalLink.scene.entities['entity:child'], id: 'entity:reviewer',
    attributes: { name: { kind: 'text', value: 'Reviewer' } } };
  withInternalLink.scene.entities[entity.id] = entity;
  const relations = withInternalLink.scene.relations;
  relations['relation:membership-reviewer'] = { ...relations['relation:membership'],
    id: 'relation:membership-reviewer', endpoints: [{ role: 'parent', target: 'entity:group' }, { role: 'child', target: entity.id }] };
  relations['relation:internal'] = { ...relations['relation:delivery'], id: 'relation:internal',
    endpoints: [{ role: 'source', target: 'entity:child' }, { role: 'target', target: entity.id }],
    attributes: { label: { kind: 'text', value: 'requests review' } } };
  const profiles = readJson('./fixtures/ds-profiles.sections.json');
  doc.sections = doc.sections.flatMap(section => section.kind === 'diagram' ? [fold, withInternalLink, ...profiles] : [section]);
  const { artifact } = buildFocusReleaseBundle(doc, { includeArtifact: true, includeHtml: false });
  const views = JSON.parse(artifact.viewsJson).diagrams;
  assert.deepEqual([fold, ...profiles].map(s => views[s.id].scene.profileRefs[0]),
    ['generic@1', 'process@1', 'erd@1', 'archimate@2', 'generic@2']);
  const root = mkdtempSync(join(tmpdir(), 'focus-ds-fold-'));
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const pages = [
      ['web', buildFocusDossier(doc)],
      ['artifact', wrapArtifact(buildFocusDossier(doc, { target: 'artifact' }))],
      ['released', assembleStandaloneDossier({ document: artifact.documentJson, manifest: artifact.manifestJson, views: artifact.viewsJson })],
    ];
    for (const [name, html] of pages) {
      const path = join(root, `${name}.html`);
      writeFileSync(path, html);
      const page = await browser.newPage({ offline: true, viewport: { width: 390, height: 844 } });
      const errors = [], requests = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
      await page.goto(pathToFileURL(path).href);
      const pairs = [['fold-diagram', 'child'], ['fold-internal-link', 'reviewer'], ['arch-diagram', 'api'], ['generic2-diagram', 'api']];
      if (name === 'released') {
        // The DS standalone reader (assembled from views.json) keeps its own live fold control.
        for (const section of doc.sections.filter(s => s.kind === 'diagram')) {
          await page.locator(`[data-st-diagram="${section.id}"]`).scrollIntoViewIfNeeded();
          await page.locator(`[data-st-diagram="${section.id}"]`).locator(svgSelector).waitFor({ state: 'visible', timeout: 4000 });
        }
        for (const [id, child] of pairs) {
          const figure = page.locator(`[data-st-diagram="${id}"]`);
          const svg = figure.locator(svgSelector);
          const control = figure.locator('button[aria-expanded]');
          const node = svg.locator(`[data-scene-occurrence="occurrence:e.${child}"]`);
          const expanded = await svg.evaluate(el => el.outerHTML);
          assert.equal(await node.isVisible(), true, `${name}/${id}`);
          await control.click();
          assert.equal(await control.getAttribute('aria-expanded'), 'false');
          assert.equal(await node.count(), 0);
          await control.click();
          assert.equal(await svg.evaluate(el => el.outerHTML), expanded);
        }
      } else {
        // The h2a page shows the expanded DS drawing; <details> swaps in the DS folded drawing without JS.
        for (const section of doc.sections.filter(s => s.kind === 'diagram')) {
          const figure = page.locator(`[data-focus-diagram="${section.id}"]`);
          assert.equal(await figure.locator('figcaption').textContent(), section.alt);
          await figure.locator(staticSvg('expanded')).waitFor({ state: 'visible', timeout: 4000 });
        }
        for (const [id, child] of pairs) {
          const figure = page.locator(`[data-focus-diagram="${id}"]`);
          const occurrence = `[data-scene-occurrence="occurrence:e.${child}"]`;
          assert.equal(await figure.locator(staticSvg('expanded')).locator(occurrence).isVisible(), true, `${name}/${id}`);
          await figure.locator('.focus-diagram-fold > summary').click();
          await figure.locator(staticSvg('folded')).waitFor({ state: 'visible' });
          assert.equal(await figure.locator('.focus-diagram-expanded').isVisible(), false);
          assert.equal(await figure.locator(staticSvg('folded')).locator(occurrence).count(), 0, `${name}/${id} folded`);
          if (id === 'fold-internal-link') {
            assert.equal(await figure.locator(staticSvg('folded')).locator('[data-scene-edge="occurrence:r.internal"]').count(), 0);
            assert.equal(await figure.locator(staticSvg('folded')).locator('[data-scene-edge="occurrence:r.delivery"]').count(), 1);
          }
          await figure.locator('.focus-diagram-fold > summary').click();
          assert.equal(await figure.locator(staticSvg('expanded')).locator(occurrence).isVisible(), true);
        }
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(requests, []);
      await page.close();
    }
  } finally {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

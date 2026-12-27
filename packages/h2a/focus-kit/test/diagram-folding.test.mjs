import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atlasWorkflowDiagram } from './diagram-fixtures.mjs';
import { chromium } from 'playwright';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assembleStandaloneDossier } from '@sentropic/design-system-elements/focus-kit';
import { buildFocusDossier, buildFocusReleaseBundle } from '../../dist/focus-build.js';

const readJson = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
// Elements 0.21.0 mounts live Svelte DiagramSceneFigure (.st-diagramSceneFigure-viewport)
// for architecture/foldable scenes and static SVG (.st-dossier__diagramViewport > svg) for flow/ERD scenes.
const liveViewportSelector = '.st-diagramSceneFigure-viewport, .st-dossier__diagramViewport > svg';
// Live DS 0.25.0 mount replaces static-only folding across web, artifact and released pages.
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
  const profiles = [atlasWorkflowDiagram(), ...readJson('./fixtures/ds-profiles.sections.json')];
  doc.sections.splice(1, 0, fold, withInternalLink, ...profiles);
  const { artifact } = buildFocusReleaseBundle(doc, { includeArtifact: true, includeHtml: false });
  const views = JSON.parse(artifact.viewsJson).diagrams;
  assert.deepEqual([fold, ...profiles].map(s => views[s.id].scene.profileRefs[0]),
    ['generic@1', 'generic@2', 'erd@1', 'archimate@2', 'generic@2']);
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
      const livePairs = [
        ['fold-diagram', 'group', 'child'],
        ['fold-internal-link', 'group', 'reviewer'],
        ['arch-diagram', 'plateforme', 'api'],
        ['generic2-diagram', 'plateforme', 'api'],
      ];
      // All three surfaces (web, artifact, released) now mount DS 0.25.0 live zone folding.
      for (const section of doc.sections.filter(s => s.kind === 'diagram')) {
        await page.locator(`[data-st-diagram="${section.id}"]`).scrollIntoViewIfNeeded();
        await page.locator(`[data-st-diagram="${section.id}"]`).locator(liveViewportSelector).first().waitFor({ state: 'visible', timeout: 4000 });
      }
      for (const [id, zone, child] of livePairs) {
        const figure = page.locator(`[data-st-diagram="${id}"]`);
        const viewport = figure.locator(liveViewportSelector).first();
        const zoneNode = viewport.locator(`[data-scene-occurrence="occurrence:e.${zone}"]`);
        const control = zoneNode.locator('button[aria-expanded]').first();
        const node = viewport.locator(`[data-scene-occurrence="occurrence:e.${child}"]`);
        assert.equal(await node.isVisible(), true, `${name}/${id}`);
        await control.click();
        await page.waitForFunction(
          ({ diagramId, childOcc }) => document.querySelector(`[data-st-diagram="${diagramId}"] [data-scene-occurrence="${childOcc}"]`) === null,
          { diagramId: id, childOcc: `occurrence:e.${child}` },
        );
        assert.equal(await zoneNode.locator('button[aria-expanded]').first().getAttribute('aria-expanded'), 'false');
        assert.equal(await node.count(), 0);
        await zoneNode.locator('button[aria-expanded]').first().click();
        await node.waitFor({ state: 'visible', timeout: 4000 });
        assert.equal(await zoneNode.locator('button[aria-expanded]').first().getAttribute('aria-expanded'), 'true');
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

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { buildFocusDossier } from '../../dist/focus-build.js';

const kit = new URL('../', import.meta.url);
const readJson = rel => JSON.parse(readFileSync(new URL(rel, kit), 'utf8'));
const screenshotDir = process.env.DS_MOUNT_SCREENSHOT_DIR;
const viewports = [360, 412];

function makeR7Dossier() {
  const doc = readJson('dossier.template.json');
  const r7 = readJson('test/fixtures/r7-components.section.json');
  doc.title = 'Fixture composants';
  doc.sections.splice(1, 0, r7);
  return doc;
}

function launchOptions() {
  const chromeOverride = process.env.CHROME_PATH;
  return chromeOverride && existsSync(chromeOverride)
    ? { headless: true, executablePath: chromeOverride, args: ['--no-sandbox'] }
    : { headless: true };
}

function countNonContainsRelations(scene) {
  return Object.values(scene?.relations ?? {}).filter(rel => rel && rel.type !== 'contains').length;
}

function measurePortraitClips(diagramId) {
  const innerWidth = window.innerWidth;
  const scrollWidth = document.documentElement.scrollWidth;
  const figure = document.querySelector(`[data-focus-diagram="${diagramId}"]`);
  const svg = figure?.querySelector('.focus-diagram-portrait .focus-diagram-expanded > .focus-diagram-view > svg');
  const svgRect = svg?.getBoundingClientRect();
  const clips = [];
  if (!svg || !svgRect || svgRect.width === 0) {
    return { innerWidth, scrollWidth, clips: [{ kind: 'missing-portrait-svg', diagramId }] };
  }
  for (const group of svg.querySelectorAll('g.st-diagramArchimateCard')) {
    const shape = group.querySelector(':scope > rect, :scope > path');
    const cardRect = shape ? shape.getBoundingClientRect() : group.getBoundingClientRect();
    const entity = group.closest('[data-scene-occurrence]')?.getAttribute('data-scene-occurrence');
    for (const text of group.querySelectorAll('text')) {
      const rect = text.getBoundingClientRect();
      if (rect.width === 0) continue;
      if (rect.right > cardRect.right + 0.5 || rect.left < cardRect.left - 0.5 || rect.bottom > cardRect.bottom + 0.5) {
        clips.push({ kind: 'archimate-text-outside-card', entity, text: text.textContent, textRight: +rect.right.toFixed(1), cardRight: +cardRect.right.toFixed(1) });
      }
    }
  }
  for (const card of svg.querySelectorAll('svg.st-diagramCard')) {
    const cardRect = card.getBoundingClientRect();
    const entity = card.getAttribute('data-entity');
    for (const text of card.querySelectorAll('text')) {
      const rect = text.getBoundingClientRect();
      if (rect.width === 0) continue;
      if (rect.right > cardRect.right + 0.5 || rect.left < cardRect.left - 0.5 || rect.bottom > cardRect.bottom + 0.5) {
        clips.push({ kind: 'legacy-text-outside-card', entity, text: text.textContent, textRight: +rect.right.toFixed(1), cardRight: +cardRect.right.toFixed(1) });
      }
    }
  }
  for (const text of svg.querySelectorAll('text')) {
    const rect = text.getBoundingClientRect();
    if (rect.width === 0) continue;
    if (rect.right > svgRect.right + 0.5 || rect.left < svgRect.left - 0.5) {
      clips.push({ kind: 'text-outside-svg', text: text.textContent, textRight: +rect.right.toFixed(1), svgRight: +svgRect.right.toFixed(1) });
    }
  }
  return { innerWidth, scrollWidth, clips };
}

test('h2a-built dossiers mount DS 0.25.0 live diagrams with folding, 9:16 portrait mode, arrows, phone safety and answer line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-ds-mount-'));
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  let browser;
  try {
    browser = await chromium.launch(launchOptions());
    const cases = [
      {
        name: 'mujoco',
        doc: readJson('test/fixtures/dossier-mujoco.json'),
        fold: { diagramId: 'archi', zone: 'entity:node', child: 'entity:mjrec' },
        expectedEdges: { archi: 2, parcours: 5 },
      },
      {
        name: 'r7-components',
        doc: makeR7Dossier(),
        fold: { diagramId: 'r7-components', zone: 'entity:plateforme', child: 'entity:api' },
        expectedEdges: { 'r7-components': 3 },
      },
    ];

    for (const { name, doc, fold, expectedEdges } of cases) {
      const htmlPath = join(root, `${name}.html`);
      writeFileSync(htmlPath, buildFocusDossier(doc));

      for (const width of viewports) {
        const context = await browser.newContext({ offline: true, viewport: { width, height: 900 } });
        const page = await context.newPage();
        const errors = [];
        const requests = [];
        page.on('pageerror', err => errors.push(err.message));
        page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
        page.on('request', req => { if (/^https?:/.test(req.url())) requests.push(req.url()); });

        await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
        await page.locator('.focus-diagram-mount .st-diagramSceneFigure-viewport').first().waitFor({ state: 'visible', timeout: 5000 });

        // (4a) Page never overflows horizontally in interactive DS mount mode.
        const layoutInteractive = await page.evaluate(() => ({
          innerWidth: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
        }));
        assert.ok(
          layoutInteractive.scrollWidth <= layoutInteractive.innerWidth,
          `${name} @ ${width}px interactive scrollWidth ${layoutInteractive.scrollWidth} > innerWidth ${layoutInteractive.innerWidth}`,
        );

        // (3) Link arrows are visible and match the scene's non-contains relations.
        for (const section of doc.sections.filter(s => s.kind === 'diagram')) {
          const expected = expectedEdges[section.id] ?? countNonContainsRelations(section.scene);
          const figure = page.locator(`[data-focus-diagram="${section.id}"]`);
          const mount = figure.locator('.focus-diagram-mount');
          const arrowReport = await mount.evaluate(el => {
            const edges = [...el.querySelectorAll('[data-scene-edge]')];
            const markers = new Set([...el.querySelectorAll('marker[id]')].map(m => m.id));
            const archiHeads = el.querySelectorAll('[data-archimate-head]').length;
            const bad = [];
            for (const edge of edges) {
              const markerEnd = edge.getAttribute('marker-end');
              const tip = edge.getAttribute('data-edge-tip');
              const archiRel = edge.getAttribute('data-archimate-relation');
              if (markerEnd) {
                const match = /^url\(#([^)]+)\)$/.exec(markerEnd);
                if (!match || !markers.has(match[1])) bad.push({ id: edge.getAttribute('data-scene-edge'), markerEnd });
              } else if (tip) {
                // process@1 renders explicit arrow-tip geometry matching data-edge-tip.
              } else if (archiRel) {
                // archimate@2 renders Sparx-faithful <g data-archimate-head> arrowheads for directed relations.
                if (archiRel !== 'access' && archiHeads === 0) {
                  bad.push({ id: edge.getAttribute('data-scene-edge'), missing: 'data-archimate-head' });
                }
              } else {
                bad.push({ id: edge.getAttribute('data-scene-edge'), missing: 'marker-end, data-edge-tip, and data-archimate-relation' });
              }
            }
            return { edgeCount: edges.length, markerCount: markers.size, archiHeads, bad };
          });
          assert.ok(arrowReport.edgeCount > 0, `${name}/${section.id} @ ${width}px has rendered edges`);
          assert.equal(arrowReport.edgeCount, expected, `${name}/${section.id} @ ${width}px edge count matches scene relations`);
          assert.deepEqual(arrowReport.bad, [], `${name}/${section.id} @ ${width}px arrow markers resolve: ${JSON.stringify(arrowReport.bad)}`);
        }

        // (1) Live container folding works on the DS mount.
        const foldFig = page.locator(`[data-focus-diagram="${fold.diagramId}"] .focus-diagram-mount`);
        const zoneOcc = `occurrence:e.${fold.zone.replace(/^entity:/, '')}`;
        const childOcc = `occurrence:e.${fold.child.replace(/^entity:/, '')}`;
        const zoneNode = foldFig.locator(`[data-scene-occurrence="${zoneOcc}"]`);
        const toggle = zoneNode.locator('button[aria-expanded]').first();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true', `${name} @ ${width}px zone starts expanded`);
        assert.equal(await foldFig.locator(`[data-scene-occurrence="${childOcc}"]`).isVisible(), true, `${name} @ ${width}px child visible before fold`);
        if (screenshotDir) {
          await foldFig.scrollIntoViewIfNeeded();
          await page.locator(`[data-focus-diagram="${fold.diagramId}"]`).screenshot({ path: join(screenshotDir, `${name}-${width}px-expanded.png`) });
        }
        await toggle.click();
        await page.waitForFunction(
          ({ diagramId, occ }) => document.querySelector(`[data-focus-diagram="${diagramId}"] .focus-diagram-mount [data-scene-occurrence="${occ}"]`) === null,
          { diagramId: fold.diagramId, occ: childOcc },
        );
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false', `${name} @ ${width}px zone collapsed`);
        if (screenshotDir) {
          await page.locator(`[data-focus-diagram="${fold.diagramId}"]`).screenshot({ path: join(screenshotDir, `${name}-${width}px-folded.png`) });
        }
        await toggle.click();
        await foldFig.locator(`[data-scene-occurrence="${childOcc}"]`).waitFor({ state: 'visible', timeout: 4000 });
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true', `${name} @ ${width}px zone re-expanded`);

        // (2) & (4b) Portrait 9:16 mode exists, can be selected, and has no clipping at 360 and 412 px.
        const targetFigure = page.locator(`[data-focus-diagram="${fold.diagramId}"]`);
        const portraitBtn = targetFigure.locator('[data-focus-portrait-toggle]');
        assert.equal(await portraitBtn.count(), 1, `${name} @ ${width}px has Portrait 9:16 toggle`);
        assert.equal(await portraitBtn.getAttribute('aria-pressed'), 'false', `${name} @ ${width}px portrait starts inactive`);
        await portraitBtn.click();
        assert.equal(await portraitBtn.getAttribute('aria-pressed'), 'true', `${name} @ ${width}px portrait active after click`);
        await targetFigure.locator('.focus-diagram-portrait .focus-diagram-expanded > .focus-diagram-view > svg').waitFor({ state: 'visible', timeout: 4000 });
        const clipReport = await page.evaluate(measurePortraitClips, fold.diagramId);
        assert.ok(clipReport.scrollWidth <= clipReport.innerWidth, `${name} @ ${width}px portrait scrollWidth ${clipReport.scrollWidth} > innerWidth ${clipReport.innerWidth}`);
        assert.deepEqual(clipReport.clips, [], `${name} @ ${width}px portrait clipped: ${JSON.stringify(clipReport.clips)}`);
        if (screenshotDir) {
          await targetFigure.scrollIntoViewIfNeeded();
          await targetFigure.screenshot({ path: join(screenshotDir, `${name}-${width}px-portrait-9x16.png`) });
        }
        await portraitBtn.click();
        assert.equal(await portraitBtn.getAttribute('aria-pressed'), 'false', `${name} @ ${width}px switches back to interactive`);
        await targetFigure.locator('.focus-diagram-mount .st-diagramSceneFigure-viewport').waitFor({ state: 'visible', timeout: 4000 });

        // (5) Option selection and copyable answer line still work.
        const firstOption = page.locator('button.option-card').first();
        await firstOption.click();
        assert.equal(await firstOption.getAttribute('aria-pressed'), 'true', `${name} @ ${width}px option selected`);
        const responseLineText = (await page.locator('output.response-line').innerText()).trim();
        assert.match(responseLineText, /^D1 A\b/, `${name} @ ${width}px response line updated: ${responseLineText}`);
        const note = page.locator('textarea[data-focus-note]').first();
        await note.fill('Test OK');
        assert.match(await page.locator('output.response-line').innerText(), /Test OK/, `${name} @ ${width}px comment in response line`);
        assert.match(await page.locator('textarea[data-focus-decisions-yaml]').inputValue(), /Test OK/, `${name} @ ${width}px comment in YAML`);

        assert.deepEqual(errors, [], `${name} @ ${width}px console/page errors`);
        assert.deepEqual(requests, [], `${name} @ ${width}px external network requests`);
        await context.close();
      }
    }
  } finally {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

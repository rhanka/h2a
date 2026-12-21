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
const screenshotSuffix = process.env.DS_MOUNT_SCREENSHOT_SUFFIX ?? '';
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

function measureMountClips(diagramId) {
  const innerWidth = window.innerWidth;
  const scrollWidth = document.documentElement.scrollWidth;
  const figure = document.querySelector(`[data-focus-diagram="${diagramId}"]`);
  const viewport = figure?.querySelector('.focus-diagram-mount .st-diagramSceneFigure-viewport');
  const clips = [];
  if (!viewport) {
    return { innerWidth, scrollWidth, clips: [{ kind: 'missing-mount-viewport', diagramId }] };
  }
  for (const group of viewport.querySelectorAll('g.st-diagramArchimateCard')) {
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
  for (const card of viewport.querySelectorAll('svg.st-diagramCard')) {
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
  for (const svg of viewport.querySelectorAll('svg')) {
    const svgRect = svg.getBoundingClientRect();
    if (svgRect.width === 0) continue;
    for (const text of svg.querySelectorAll('text')) {
      const rect = text.getBoundingClientRect();
      if (rect.width === 0) continue;
      if (rect.right > svgRect.right + 0.5 || rect.left < svgRect.left - 0.5) {
        clips.push({ kind: 'text-outside-svg', text: text.textContent, textRight: +rect.right.toFixed(1), svgRight: +svgRect.right.toFixed(1) });
      }
    }
  }
  // Check leaf HTML diagram cards (generic@2 / process@1) for text extending past the card box.
  for (const node of viewport.querySelectorAll('[data-scene-occurrence]:not([data-scene-kind="zone"])')) {
    const nodeRect = node.getBoundingClientRect();
    if (nodeRect.width === 0) continue;
    const entity = node.getAttribute('data-scene-occurrence');
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let current;
    while ((current = walker.nextNode())) {
      if (!current.textContent?.trim() || current.parentElement?.closest('svg, button, .sr-only')) continue;
      const range = document.createRange();
      range.selectNodeContents(current);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0) continue;
      if (rect.right > nodeRect.right + 0.5 || rect.left < nodeRect.left - 0.5 || rect.bottom > nodeRect.bottom + 0.5) {
        clips.push({ kind: 'html-text-outside-card', entity, text: current.textContent.trim(), textRight: +rect.right.toFixed(1), cardRight: +nodeRect.right.toFixed(1) });
      }
    }
  }
  return { innerWidth, scrollWidth, clips };
}

test('h2a-built dossiers mount DS 0.25.0 live diagrams with folding, arrows, no clipping, phone safety and answer line', async () => {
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
          await page.locator(`[data-focus-diagram="${fold.diagramId}"]`).screenshot({ path: join(screenshotDir, `${name}-${width}px-expanded${screenshotSuffix}.png`) });
        }
        await toggle.click();
        await page.waitForFunction(
          ({ diagramId, occ }) => document.querySelector(`[data-focus-diagram="${diagramId}"] .focus-diagram-mount [data-scene-occurrence="${occ}"]`) === null,
          { diagramId: fold.diagramId, occ: childOcc },
        );
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false', `${name} @ ${width}px zone collapsed`);
        if (screenshotDir) {
          await page.locator(`[data-focus-diagram="${fold.diagramId}"]`).screenshot({ path: join(screenshotDir, `${name}-${width}px-folded${screenshotSuffix}.png`) });
        }
        await toggle.click();
        await foldFig.locator(`[data-scene-occurrence="${childOcc}"]`).waitFor({ state: 'visible', timeout: 4000 });
        assert.equal(await zoneNode.locator('button[aria-expanded]').first().getAttribute('aria-expanded'), 'true', `${name} @ ${width}px zone re-expanded`);

        // (4b) No home-made h2a portrait/stacking toggle, and no clipped card text inside the live DS mount.
        const targetFigure = page.locator(`[data-focus-diagram="${fold.diagramId}"]`);
        assert.equal(await targetFigure.locator('[data-focus-portrait-toggle]').count(), 0, `${name} @ ${width}px must not render a home-made h2a portrait toggle`);
        assert.equal(await targetFigure.locator('.focus-diagram-portrait').count(), 0, `${name} @ ${width}px must not render h2a-side portrait stacking`);
        for (const section of doc.sections.filter(s => s.kind === 'diagram')) {
          const clipReport = await page.evaluate(measureMountClips, section.id);
          assert.ok(clipReport.scrollWidth <= clipReport.innerWidth, `${name}/${section.id} @ ${width}px scrollWidth ${clipReport.scrollWidth} > innerWidth ${clipReport.innerWidth}`);
          assert.deepEqual(clipReport.clips, [], `${name}/${section.id} @ ${width}px clipped: ${JSON.stringify(clipReport.clips)}`);
        }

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

function fnv1a64(input) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(input, 'utf8')) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, '0')}`;
}

function withPresentation(section, mutate) {
  const clone = structuredClone(section);
  const ext = clone.scene.extensions.find(item => item.namespace === 'sentropic:diagram-presentation');
  const presentation = JSON.parse(ext.source);
  mutate(presentation, clone);
  ext.source = JSON.stringify(presentation);
  ext.contentHash = fnv1a64(ext.source);
  return clone;
}

function makeArchimateMultiCardDossier() {
  const doc = readJson('dossier.template.json');
  const section = withPresentation(readJson('test/fixtures/r7-components.section.json'), (presentation, clone) => {
    clone.scene.entities['entity:router'] = {
      id: 'entity:router', profile: 'archimate@2', type: 'application-component',
      attributes: { name: { kind: 'text', value: 'Routeur' }, layer: { kind: 'enum', value: 'application' }, aspect: { kind: 'enum', value: 'active' } },
    };
    clone.scene.entities['entity:queue'] = {
      id: 'entity:queue', profile: 'archimate@2', type: 'application-service',
      attributes: { name: { kind: 'text', value: 'File messages' }, layer: { kind: 'enum', value: 'application' }, aspect: { kind: 'enum', value: 'behaviour' } },
    };
    clone.scene.relations['relation:g5'] = {
      id: 'relation:g5', profile: 'archimate@2', type: 'groupingContainment',
      endpoints: [{ role: 'parent', target: 'entity:plateforme' }, { role: 'child', target: 'entity:router' }], attributes: {},
    };
    clone.scene.relations['relation:g6'] = {
      id: 'relation:g6', profile: 'archimate@2', type: 'groupingContainment',
      endpoints: [{ role: 'parent', target: 'entity:plateforme' }, { role: 'child', target: 'entity:queue' }], attributes: {},
    };
    clone.scene.relations['relation:s4'] = {
      id: 'relation:s4', profile: 'archimate@2', type: 'serving',
      endpoints: [{ role: 'source', target: 'entity:router' }, { role: 'target', target: 'entity:api' }], attributes: {},
    };
    clone.scene.relations['relation:s5'] = {
      id: 'relation:s5', profile: 'archimate@2', type: 'serving',
      endpoints: [{ role: 'source', target: 'entity:queue' }, { role: 'target', target: 'entity:router' }], attributes: {},
    };
    presentation.entities['entity:router'] = { anatomy: 'v2', icon: 'api', text: { kicker: 'Composant', body: 'Aiguille les flux' } };
    presentation.entities['entity:queue'] = { anatomy: 'v2', icon: 'db', text: { kicker: 'Service', body: 'Tampon asynchrone' } };
  });
  section.id = 'archi-multi-card';
  section.targetRef = section.id;
  section.scene.documentId = 'document:archi-multi-card';
  doc.title = 'ArchiMate multi-card zone';
  doc.sections.splice(1, 0, section);
  return doc;
}

function makeArchimateLongZoneTitlesDossier() {
  const doc = readJson('dossier.template.json');
  const section = withPresentation(readJson('test/fixtures/r7-components.section.json'), (presentation, clone) => {
    // Drop cross-zone links that DS 0.25.0 build-time router rejects with route-obstructed;
    // lane routing for ArchiMate comes with DS #515.
    delete clone.scene.relations['relation:s1'];
    delete clone.scene.relations['relation:a1'];
    delete clone.scene.relations['relation:s3'];
    const titles = {
      'entity:poste': 'Poste de travail',
      'entity:plateforme': 'Plateforme centrale',
      'entity:identite': 'Service identite',
      'entity:donnees': 'Stockage dossiers',
    };
    for (const [id, title] of Object.entries(titles)) {
      presentation.entities[id].text.title = title;
      clone.scene.entities[id].attributes.name.value = title;
    }
  });
  section.id = 'archi-long-titles';
  section.targetRef = section.id;
  section.scene.documentId = 'document:archi-long-titles';
  doc.title = 'ArchiMate long zone titles';
  doc.sections.splice(1, 0, section);
  return doc;
}

async function waitDiagramSettled(page, diagramId) {
  await page.locator(`[data-focus-diagram="${diagramId}"] .st-diagramSceneFigure-viewport`).waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForFunction(() => !document.querySelector('[data-scene-layout-pending]'), { timeout: 10000 }).catch(() => {});
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(350);
}

async function readDs1Geometry(page, diagramId) {
  return page.evaluate((id) => {
    const host = document.querySelector(`[data-focus-diagram="${id}"]`);
    const fig = host.querySelector('.st-diagramSceneFigure');
    const vp = fig.querySelector('.st-diagramSceneFigure-viewport');
    const portraitBtn = fig.querySelector('.st-diagramSceneFigure-portrait');
    const zoom = Number.parseFloat(getComputedStyle(vp).getPropertyValue('--st-diagram-zoom')) || 1;
    const parsePx = v => Number.parseFloat(String(v ?? '0')) || 0;
    const zones = [...fig.querySelectorAll('[data-scene-kind="zone"]')].map(z => ({
      occ: z.dataset.sceneOccurrence,
      wx: parsePx(z.style.left),
      wy: parsePx(z.style.top),
      ww: parsePx(z.style.width),
      wh: parsePx(z.style.height),
      hasToggle: z.querySelector('button[aria-expanded]') !== null,
    }));
    const cards = [...fig.querySelectorAll('[data-scene-kind="card"]')].map(c => ({
      occ: c.dataset.sceneOccurrence,
      ww: parsePx(c.style.width),
      wh: parsePx(c.style.height),
      hasToggle: c.querySelector('button[aria-expanded]') !== null,
    }));
    const distToSeg = (px, py, ax, ay, bx, by) => {
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
      return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    };
    const edgePaths = new Map([...fig.querySelectorAll('[data-scene-edge]')].map(e => [e.getAttribute('data-scene-edge'), e]));
    const leaders = fig.querySelectorAll('[data-scene-leader]').length;
    const labels = [...fig.querySelectorAll('[data-scene-label]')].map(el => {
      const x = parsePx(el.style.left), y = parsePx(el.style.top);
      const w = parsePx(el.style.width), h = parsePx(el.style.height);
      const occ = el.getAttribute('data-scene-label');
      const pathEl = edgePaths.get(occ);
      let distToRoute = null;
      if (pathEl && typeof pathEl.getTotalLength === 'function') {
        const total = pathEl.getTotalLength();
        if (total > 0) {
          const steps = Math.max(80, Math.min(1000, Math.ceil(total / 2)));
          let best = Infinity;
          let prev = pathEl.getPointAtLength(0);
          for (let i = 1; i <= steps; i += 1) {
            const pt = pathEl.getPointAtLength((total * i) / steps);
            best = Math.min(best, distToSeg(x + w / 2, y + h / 2, prev.x, prev.y, pt.x, pt.y));
            prev = pt;
          }
          distToRoute = +best.toFixed(2);
        }
      }
      return { occ, text: el.textContent?.trim() ?? '', distToRoute };
    });
    const textSizes = [];
    for (const el of vp.querySelectorAll('text, span, div, p, strong, small, h3, h4')) {
      if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const rawFs = parsePx(getComputedStyle(el).fontSize);
      textSizes.push({ text: el.textContent.trim().slice(0, 24), tag: el.tagName, rawFs: +rawFs.toFixed(2), renderedFs: +(rawFs * zoom).toFixed(2) });
    }
    textSizes.sort((a, b) => a.renderedFs - b.renderedFs);
    return {
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      vpScrollWidth: vp.scrollWidth,
      vpClientWidth: vp.clientWidth,
      portraitPressed: portraitBtn?.getAttribute('aria-pressed') ?? null,
      readout: fig.querySelector('.st-diagramSceneFigure-readout')?.textContent?.trim() ?? null,
      zoom: +zoom.toFixed(3),
      zones,
      cards,
      labels,
      leaders,
      minText: textSizes[0] ?? null,
      smallTexts: textSizes.filter(t => t.renderedFs < 10).slice(0, 5),
    };
  }, diagramId);
}

function assertZonesStacked(zones, label) {
  assert.ok(zones.length >= 2, `${label}: expected >= 2 zones, got ${zones.length}`);
  const sorted = [...zones].sort((a, b) => a.wy - b.wy);
  for (let i = 1; i < sorted.length; i += 1) {
    assert.ok(
      sorted[i].wy >= sorted[i - 1].wy + sorted[i - 1].wh - 1,
      `${label}: zone ${sorted[i].occ} (y=${sorted[i].wy}) must stack below ${sorted[i - 1].occ} (bottom=${sorted[i - 1].wy + sorted[i - 1].wh})`,
    );
    assert.ok(Math.abs(sorted[i].wx - sorted[0].wx) <= 1, `${label}: zone ${sorted[i].occ} x=${sorted[i].wx} must align with ${sorted[0].wx}`);
  }
}

function assertCardParity(wideCards, phoneCards, label) {
  const wideMap = new Map(wideCards.map(c => [c.occ, c]));
  assert.ok(wideMap.size > 0, `${label}: wide view must have cards`);
  for (const phoneCard of phoneCards) {
    const wideCard = wideMap.get(phoneCard.occ);
    assert.ok(wideCard, `${label}: missing card ${phoneCard.occ} in wide view`);
    assert.ok(Math.abs(phoneCard.ww - wideCard.ww) <= 0.5, `${label}: ${phoneCard.occ} width ${phoneCard.ww} != wide ${wideCard.ww}`);
    assert.ok(Math.abs(phoneCard.wh - wideCard.wh) <= 0.5, `${label}: ${phoneCard.occ} height ${phoneCard.wh} != wide ${wideCard.wh}`);
    const wideRatio = wideCard.ww / wideCard.wh;
    const phoneRatio = phoneCard.ww / phoneCard.wh;
    assert.ok(Math.abs(phoneRatio - wideRatio) <= 0.01, `${label}: ${phoneCard.occ} ratio ${phoneRatio.toFixed(3)} != wide ${wideRatio.toFixed(3)}`);
  }
}

async function verifyZoneAndCardFolding(page, { diagramId, zoneOcc, childOcc, cardOcc, name, width }) {
  const fig = page.locator(`[data-focus-diagram="${diagramId}"] .st-diagramSceneFigure`);
  await fig.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);

  if (screenshotDir) {
    await page.screenshot({
      path: join(screenshotDir, `${name}-${width}px-light-expanded${screenshotSuffix}.png`),
      fullPage: false,
    });
  }

  // (a) Zone fold: aria-expanded toggles and child occurrence is removed and re-added.
  const zoneToggle = fig.locator(`[data-scene-occurrence="${zoneOcc}"] button[aria-expanded]`).first();
  assert.equal(await zoneToggle.getAttribute('aria-expanded'), 'true', `${name}@${width}: zone ${zoneOcc} starts expanded`);
  assert.equal(await fig.locator(`[data-scene-occurrence="${childOcc}"]`).isVisible(), true, `${name}@${width}: child ${childOcc} visible before zone fold`);
  await zoneToggle.click();
  await page.waitForFunction(
    ({ id, occ }) => document.querySelector(`[data-focus-diagram="${id}"] .st-diagramSceneFigure [data-scene-occurrence="${occ}"]`) === null,
    { id: diagramId, occ: childOcc },
  );
  assert.equal(await zoneToggle.getAttribute('aria-expanded'), 'false', `${name}@${width}: zone ${zoneOcc} folded`);
  if (screenshotDir) {
    await page.screenshot({
      path: join(screenshotDir, `${name}-${width}px-light-zone-folded${screenshotSuffix}.png`),
      fullPage: false,
    });
  }
  await zoneToggle.click();
  await fig.locator(`[data-scene-occurrence="${childOcc}"]`).waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await zoneToggle.getAttribute('aria-expanded'), 'true', `${name}@${width}: zone ${zoneOcc} re-expanded`);

  // (b) Card fold: aria-expanded toggles and card content is removed/hidden and re-added (height shrinks then restores).
  const cardNode = fig.locator(`[data-scene-occurrence="${cardOcc}"]`);
  const cardToggle = cardNode.locator('button[aria-expanded]').first();
  const readCardState = () => cardNode.evaluate(el => ({
    expanded: el.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded') ?? null,
    worldH: Number.parseFloat(el.style.height) || 0,
    childCount: el.querySelectorAll('p, [data-scene-card-body], [data-archimate-role="body"]').length,
    textLen: (el.innerText ?? '').trim().length,
  }));
  const before = await readCardState();
  assert.equal(before.expanded, 'true', `${name}@${width}: card ${cardOcc} starts expanded`);
  await cardToggle.click();
  await page.waitForFunction(
    ({ id, occ }) => document.querySelector(`[data-focus-diagram="${id}"] .st-diagramSceneFigure [data-scene-occurrence="${occ}"] button[aria-expanded]`)?.getAttribute('aria-expanded') === 'false',
    { id: diagramId, occ: cardOcc },
  );
  await page.waitForTimeout(200);
  const folded = await readCardState();
  assert.equal(folded.expanded, 'false', `${name}@${width}: card ${cardOcc} folded`);
  assert.ok(folded.worldH < before.worldH - 10, `${name}@${width}: card ${cardOcc} height must shrink on fold (${before.worldH} -> ${folded.worldH})`);
  assert.ok(folded.textLen < before.textLen || folded.childCount < before.childCount, `${name}@${width}: card ${cardOcc} body must be removed/hidden on fold`);
  if (screenshotDir) {
    await page.screenshot({
      path: join(screenshotDir, `${name}-${width}px-light-card-folded${screenshotSuffix}.png`),
      fullPage: false,
    });
  }
  await cardToggle.click();
  await page.waitForFunction(
    ({ id, occ }) => document.querySelector(`[data-focus-diagram="${id}"] .st-diagramSceneFigure [data-scene-occurrence="${occ}"] button[aria-expanded]`)?.getAttribute('aria-expanded') === 'true',
    { id: diagramId, occ: cardOcc },
  );
  await page.waitForTimeout(200);
  const restored = await readCardState();
  assert.ok(Math.abs(restored.worldH - before.worldH) <= 1, `${name}@${width}: card ${cardOcc} height must restore on unfold (${before.worldH} -> ${restored.worldH})`);
}

const ds1Widths = [360, 412, 1440];

test('DS-1 MuJoCo: 9:16 stacked zones, identical card size/ratio vs 1440, on-route labels, no overflow, zone and card folding', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-ds1-mujoco-'));
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  let browser;
  try {
    browser = await chromium.launch(launchOptions());
    const htmlPath = join(root, 'mujoco.html');
    writeFileSync(htmlPath, buildFocusDossier(readJson('test/fixtures/dossier-mujoco.json')));
    const byWidth = new Map();
    for (const width of ds1Widths) {
      const context = await browser.newContext({ offline: true, viewport: { width, height: 900 }, colorScheme: 'light' });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', err => errors.push(err.message));
      page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
      await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
      await waitDiagramSettled(page, 'archi');
      const g = await readDs1Geometry(page, 'archi');
      byWidth.set(width, g);

      assert.deepEqual(errors, [], `mujoco@${width} console/page errors`);
      assert.ok(g.scrollWidth <= g.innerWidth, `mujoco@${width} doc scrollWidth ${g.scrollWidth} > innerWidth ${g.innerWidth}`);
      assert.ok(g.vpScrollWidth <= g.vpClientWidth + 1, `mujoco@${width} vp scrollWidth ${g.vpScrollWidth} > vpClientWidth ${g.vpClientWidth}`);
      assert.equal(g.portraitPressed, width <= 480 ? 'true' : 'false', `mujoco@${width} DS Portrait 9:16 aria-pressed`);
      assert.equal(g.leaders, 0, `mujoco@${width} must have zero leader lines`);
      assert.ok(g.labels.length >= 2, `mujoco@${width} must render arrow labels`);
      for (const lbl of g.labels) {
        assert.ok(lbl.distToRoute !== null && lbl.distToRoute <= 2, `mujoco@${width} label "${lbl.text}" distance ${lbl.distToRoute} > 2`);
      }
      if (width <= 480) assertZonesStacked(g.zones, `mujoco@${width}`);

      await verifyZoneAndCardFolding(page, {
        diagramId: 'archi',
        zoneOcc: 'occurrence:e.node',
        childOcc: 'occurrence:e.mjrec',
        cardOcc: 'occurrence:e.mjrec',
        name: 'mujoco',
        width,
      });
      await context.close();
    }
    const wide = byWidth.get(1440);
    for (const phoneW of [360, 412]) {
      assertCardParity(wide.cards, byWidth.get(phoneW).cards, `mujoco 1440 vs ${phoneW}`);
    }
  } finally {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('DS-1 MuJoCo: no rendered text under 10 CSS px at 360, 412, and 1440 px', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-ds1-mujoco-font-'));
  let browser;
  try {
    browser = await chromium.launch(launchOptions());
    const htmlPath = join(root, 'mujoco.html');
    writeFileSync(htmlPath, buildFocusDossier(readJson('test/fixtures/dossier-mujoco.json')));
    const underTen = [];
    for (const width of ds1Widths) {
      const context = await browser.newContext({ offline: true, viewport: { width, height: 900 }, colorScheme: 'light' });
      const page = await context.newPage();
      await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
      await waitDiagramSettled(page, 'archi');
      const g = await readDs1Geometry(page, 'archi');
      if (g.smallTexts.length > 0) {
        underTen.push({ width, zoom: g.zoom, readout: g.readout, minText: g.minText, smallTexts: g.smallTexts });
      }
      await context.close();
    }
    assert.deepEqual(underTen, [], `Rendered text below 10 CSS px: ${JSON.stringify(underTen)}`);
  } finally {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('DS-1 ArchiMate repros (multi-card zone, long zone titles): mount, 9:16, no overflow, zone and card folding', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-ds1-archi-'));
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  let browser;
  try {
    browser = await chromium.launch(launchOptions());
    const archiCases = [
      {
        name: 'archi-multi-card',
        doc: makeArchimateMultiCardDossier(),
        diagramId: 'archi-multi-card',
        zoneOcc: 'occurrence:e.plateforme',
        childOcc: 'occurrence:e.router',
        cardOcc: 'occurrence:e.api',
      },
      {
        name: 'archi-long-titles',
        doc: makeArchimateLongZoneTitlesDossier(),
        diagramId: 'archi-long-titles',
        zoneOcc: 'occurrence:e.plateforme',
        childOcc: 'occurrence:e.api',
        cardOcc: 'occurrence:e.api',
      },
    ];
    for (const cfg of archiCases) {
      const htmlPath = join(root, `${cfg.name}.html`);
      writeFileSync(htmlPath, buildFocusDossier(cfg.doc));
      const byWidth = new Map();
      for (const width of ds1Widths) {
        const context = await browser.newContext({ offline: true, viewport: { width, height: 900 }, colorScheme: 'light' });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', err => errors.push(err.message));
        page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
        await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
        await waitDiagramSettled(page, cfg.diagramId);
        const g = await readDs1Geometry(page, cfg.diagramId);
        byWidth.set(width, g);

        assert.deepEqual(errors, [], `${cfg.name}@${width} console/page errors`);
        assert.ok(g.scrollWidth <= g.innerWidth, `${cfg.name}@${width} doc scrollWidth ${g.scrollWidth} > innerWidth ${g.innerWidth}`);
        if (width <= 480) {
          assert.ok(g.vpScrollWidth <= g.vpClientWidth + 1, `${cfg.name}@${width} vp scrollWidth ${g.vpScrollWidth} > vpClientWidth ${g.vpClientWidth}`);
          assert.equal(g.portraitPressed, 'true', `${cfg.name}@${width} DS Portrait 9:16 active`);
          assertZonesStacked(g.zones, `${cfg.name}@${width}`);
        } else {
          assert.equal(g.portraitPressed, 'false', `${cfg.name}@${width} DS Portrait 9:16 inactive on desktop`);
        }

        await verifyZoneAndCardFolding(page, {
          diagramId: cfg.diagramId,
          zoneOcc: cfg.zoneOcc,
          childOcc: cfg.childOcc,
          cardOcc: cfg.cardOcc,
          name: cfg.name,
          width,
        });
        await context.close();
      }
      const wide = byWidth.get(1440);
      for (const phoneW of [360, 412]) {
        assertCardParity(wide.cards, byWidth.get(phoneW).cards, `${cfg.name} 1440 vs ${phoneW}`);
      }
    }
  } finally {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

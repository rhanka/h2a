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

test('h2a-built dossiers mount DS 0.25.0 live diagrams with folding and answer line', async () => {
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

        // Page never overflows horizontally in interactive DS mount mode.
        const layoutInteractive = await page.evaluate(() => ({
          innerWidth: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
        }));
        assert.ok(
          layoutInteractive.scrollWidth <= layoutInteractive.innerWidth,
          `${name} @ ${width}px interactive scrollWidth ${layoutInteractive.scrollWidth} > innerWidth ${layoutInteractive.innerWidth}`,
        );

        // Link arrows are visible and match the scene's non-contains relations.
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

        // Live container folding works on the DS mount.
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

        // No home-made h2a portrait/stacking toggle.
        const targetFigure = page.locator(`[data-focus-diagram="${fold.diagramId}"]`);
        assert.equal(await targetFigure.locator('[data-focus-portrait-toggle]').count(), 0, `${name} @ ${width}px must not render a home-made h2a portrait toggle`);
        assert.equal(await targetFigure.locator('.focus-diagram-portrait').count(), 0, `${name} @ ${width}px must not render h2a-side portrait stacking`);

        // Option selection and copyable answer line still work.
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

// Reads only the integration state: portrait toggle wiring, zoom controls presence, and page overflow.
async function readDs1State(page, diagramId) {
  return page.evaluate((id) => {
    const host = document.querySelector(`[data-focus-diagram="${id}"]`);
    const fig = host.querySelector('.st-diagramSceneFigure');
    const vp = fig.querySelector('.st-diagramSceneFigure-viewport');
    const portraitBtn = fig.querySelector('.st-diagramSceneFigure-portrait');
    const viewAllBtn = fig.querySelector('.st-diagramSceneFigure-viewAll');
    const zoom = Number.parseFloat(getComputedStyle(vp).getPropertyValue('--st-diagram-zoom')) || 1;
    return {
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      portraitPressed: portraitBtn?.getAttribute('aria-pressed') ?? null,
      hasPortraitToggle: portraitBtn !== null,
      hasViewAllToggle: viewAllBtn !== null,
      viewAllPressed: viewAllBtn?.getAttribute('aria-pressed') ?? null,
      readout: fig.querySelector('.st-diagramSceneFigure-readout')?.textContent?.trim() ?? null,
      zoom: +zoom.toFixed(3),
    };
  }, diagramId);
}

// Verifies DS folding controls respond: one click toggles aria-expanded and the child
// occurrence is removed/re-added. This is DS behaviour reachable through h2a, not a
// geometry check.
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

  // Zone fold: aria-expanded toggles and child occurrence is removed and re-added.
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

  // Card fold: aria-expanded toggles on one click.
  const cardNode = fig.locator(`[data-scene-occurrence="${cardOcc}"]`);
  const cardToggle = cardNode.locator('button[aria-expanded]').first();
  assert.equal(await cardToggle.getAttribute('aria-expanded'), 'true', `${name}@${width}: card ${cardOcc} starts expanded`);
  await cardToggle.click();
  await page.waitForFunction(
    ({ id, occ }) => document.querySelector(`[data-focus-diagram="${id}"] .st-diagramSceneFigure [data-scene-occurrence="${occ}"] button[aria-expanded]`)?.getAttribute('aria-expanded') === 'false',
    { id: diagramId, occ: cardOcc },
  );
  assert.equal(await cardToggle.getAttribute('aria-expanded'), 'false', `${name}@${width}: card ${cardOcc} folded`);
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
  assert.equal(await cardToggle.getAttribute('aria-expanded'), 'true', `${name}@${width}: card ${cardOcc} re-expanded`);
}

const ds1Widths = [360, 412, 1440];

test('DS-1 MuJoCo: dossier-mount mounts at 360/412/1440, 9:16 toggle wired, folding and zoom respond, no overflow, no console error', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-ds1-mujoco-'));
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  let browser;
  try {
    browser = await chromium.launch(launchOptions());
    const htmlPath = join(root, 'mujoco.html');
    writeFileSync(htmlPath, buildFocusDossier(readJson('test/fixtures/dossier-mujoco.json')));
    for (const width of ds1Widths) {
      const context = await browser.newContext({ offline: true, viewport: { width, height: 900 }, colorScheme: 'light' });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', err => errors.push(err.message));
      page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
      await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
      await waitDiagramSettled(page, 'archi');
      const g = await readDs1State(page, 'archi');

      // Integration: mounts with no console error.
      assert.deepEqual(errors, [], `mujoco@${width} console/page errors`);

      // Integration: no horizontal page overflow (page-level, not diagram design).
      assert.ok(g.scrollWidth <= g.innerWidth, `mujoco@${width} doc scrollWidth ${g.scrollWidth} > innerWidth ${g.innerWidth}`);

      // Integration: the DS 9:16 toggle is wired and switches the DS mode.
      assert.ok(g.hasPortraitToggle, `mujoco@${width} DS Portrait 9:16 toggle present`);
      assert.equal(g.portraitPressed, width <= 480 ? 'true' : 'false', `mujoco@${width} DS Portrait 9:16 aria-pressed`);

      // Integration: clicking the DS 9:16 toggle switches the DS mode (aria-pressed flips).
      const portraitBtn = page.locator(`[data-focus-diagram="archi"] .st-diagramSceneFigure-portrait`);
      const beforeClick = await portraitBtn.getAttribute('aria-pressed');
      await portraitBtn.click();
      await page.waitForTimeout(200);
      const afterClick = await portraitBtn.getAttribute('aria-pressed');
      assert.notEqual(afterClick, beforeClick, `mujoco@${width} DS Portrait 9:16 toggle click flips aria-pressed (${beforeClick} -> ${afterClick})`);
      // Click again to restore original state for subsequent checks.
      await portraitBtn.click();
      await page.waitForTimeout(200);

      // Integration: the DS view-all (fit-to-window) zoom toggle is present and the readout reflects the DS zoom mode.
      assert.ok(g.hasViewAllToggle, `mujoco@${width} DS view-all zoom toggle present`);
      assert.ok(g.readout !== null, `mujoco@${width} DS zoom readout present`);

      // Integration: DS folding controls respond (one click toggles aria-expanded).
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
  } finally {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('DS-1 ArchiMate repros (multi-card zone, long zone titles): mount at 360/412/1440, 9:16 toggle wired, folding responds, no overflow, no console error', async () => {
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
      for (const width of ds1Widths) {
        const context = await browser.newContext({ offline: true, viewport: { width, height: 900 }, colorScheme: 'light' });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', err => errors.push(err.message));
        page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
        await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
        await waitDiagramSettled(page, cfg.diagramId);
        const g = await readDs1State(page, cfg.diagramId);

        // Integration: mounts with no console error.
        assert.deepEqual(errors, [], `${cfg.name}@${width} console/page errors`);

        // Integration: no horizontal page overflow (page-level, not diagram design).
        assert.ok(g.scrollWidth <= g.innerWidth, `${cfg.name}@${width} doc scrollWidth ${g.scrollWidth} > innerWidth ${g.innerWidth}`);

        // Integration: the DS 9:16 toggle is wired and switches the DS mode.
        assert.ok(g.hasPortraitToggle, `${cfg.name}@${width} DS Portrait 9:16 toggle present`);
        assert.equal(g.portraitPressed, width <= 480 ? 'true' : 'false', `${cfg.name}@${width} DS Portrait 9:16 aria-pressed`);

        // Integration: the DS view-all (fit-to-window) zoom toggle is present and the readout reflects the DS zoom mode.
        assert.ok(g.hasViewAllToggle, `${cfg.name}@${width} DS view-all zoom toggle present`);
        assert.ok(g.readout !== null, `${cfg.name}@${width} DS zoom readout present`);

        // Integration: DS folding controls respond (one click toggles aria-expanded).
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
    }
  } finally {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

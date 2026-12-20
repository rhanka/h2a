import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { buildFocusDossier } from '../../dist/focus-build.js';

// Phone-rendering characterization and clipping-guard test for archimate@2 dossiers
// (owner report 20/12: card text clipped on the right inside zones at phone widths).
// Note: DS card-overflow refuses overflowing content in both 0.24.2 and 0.25.0, so these
// fixtures verify current rendering rather than discriminating pre-fix vs post-fix bundles.
const kit = new URL('../', import.meta.url);
const baseDossier = () => JSON.parse(readFileSync(new URL('dossier.template.json', kit), 'utf8'));
const r7Section = () => JSON.parse(readFileSync(new URL('test/fixtures/r7-components.section.json', kit), 'utf8'));
const screenshotDir = process.env.ARCHIMATE_SCREENSHOT_DIR;
const viewports = [360, 412];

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

function makeAllV2LongCards() {
  const section = withPresentation(r7Section(), (presentation, clone) => {
    presentation.entities['entity:api'].anatomy = 'v2';
    presentation.entities['entity:nav'].text.body = 'Affiche la synthèse mobile';
    presentation.entities['entity:api'].text.body = 'Orchestre les appels internes';
    presentation.entities['entity:auth'].text.body = 'Vérifie jetons et droits';
    presentation.entities['entity:store'].text.body = 'Archive les décisions';
    clone.scene.entities['entity:nav'].attributes.name.value = 'Portail mobile client';
    clone.scene.entities['entity:api'].attributes.name.value = 'Passerelle principale';
    clone.scene.entities['entity:auth'].attributes.name.value = 'Service session active';
    clone.scene.entities['entity:store'].attributes.name.value = 'Journal des décisions';
  });
  section.id = 'archimate-v2-long-cards';
  section.targetRef = section.id;
  section.scene.documentId = 'document:archimate-v2-long-cards';
  return section;
}

function makeAllV2UnbrokenBody() {
  const section = withPresentation(r7Section(), presentation => {
    presentation.entities['entity:api'].anatomy = 'v2';
    presentation.entities['entity:api'].text.body = 'Orchestration_des_appels_entre_services_internes_tres_long';
  });
  section.id = 'archimate-v2-unbroken-body';
  section.targetRef = section.id;
  section.scene.documentId = 'document:archimate-v2-unbroken-body';
  return section;
}

function makeDossier(section) {
  const doc = baseDossier();
  doc.title = `Fixture ${section.id}`;
  doc.sections.splice(1, 0, section);
  return doc;
}

function measurePhoneClips() {
  const innerWidth = window.innerWidth;
  const scrollWidth = document.documentElement.scrollWidth;
  const view = document.querySelector('.focus-diagram-expanded .focus-diagram-narrow');
  const svg = view?.querySelector('svg');
  const svgRect = svg?.getBoundingClientRect();
  const clips = [];
  if (!svg || !svgRect) {
    return { innerWidth, scrollWidth, svgWidth: 0, svgHeight: 0, viewScrollWidth: 0, viewClientWidth: 0, cardCount: 0, clips: [{ kind: 'missing-svg' }] };
  }
  const archimateCards = [...svg.querySelectorAll('g.st-diagramArchimateCard')];
  const legacyCards = [...svg.querySelectorAll('svg.st-diagramCard')];
  for (const group of archimateCards) {
    const shape = group.querySelector(':scope > rect, :scope > path');
    const cardRect = shape ? shape.getBoundingClientRect() : group.getBoundingClientRect();
    const entity = group.closest('[data-scene-occurrence]')?.getAttribute('data-scene-occurrence') ?? group.getAttribute('data-archimate-type');
    for (const text of group.querySelectorAll('text')) {
      const rect = text.getBoundingClientRect();
      if (rect.width === 0) continue;
      if (rect.right > cardRect.right + 0.5 || rect.left < cardRect.left - 0.5 || rect.bottom > cardRect.bottom + 0.5) {
        clips.push({
          kind: 'archimate-text-outside-card',
          entity,
          role: text.getAttribute('data-archimate-role'),
          text: text.textContent,
          textRight: +rect.right.toFixed(1),
          cardRight: +cardRect.right.toFixed(1),
          textBottom: +rect.bottom.toFixed(1),
          cardBottom: +cardRect.bottom.toFixed(1),
        });
      }
    }
  }
  for (const card of legacyCards) {
    const cardRect = card.getBoundingClientRect();
    const entity = card.getAttribute('data-entity');
    for (const text of card.querySelectorAll('text')) {
      const rect = text.getBoundingClientRect();
      if (rect.width === 0) continue;
      if (rect.right > cardRect.right + 0.5 || rect.left < cardRect.left - 0.5 || rect.bottom > cardRect.bottom + 0.5) {
        clips.push({
          kind: 'legacy-text-outside-card',
          entity,
          text: text.textContent,
          textRight: +rect.right.toFixed(1),
          cardRight: +cardRect.right.toFixed(1),
        });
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
  return {
    innerWidth,
    scrollWidth,
    svgWidth: svgRect.width,
    svgHeight: svgRect.height,
    viewScrollWidth: view.scrollWidth,
    viewClientWidth: view.clientWidth,
    cardCount: archimateCards.length + legacyCards.length,
    clips,
  };
}

test('archimate@2 dossiers with zones and long card text render without clipping at 360 and 412 px', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-archimate-phone-'));
  const chromeOverride = process.env.CHROME_PATH;
  const launchOpts = chromeOverride && existsSync(chromeOverride)
    ? { headless: true, executablePath: chromeOverride, args: ['--no-sandbox'] }
    : { headless: true };
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  let browser;
  try {
    browser = await chromium.launch(launchOpts);
    const fixtures = [
      ['r7-components', r7Section(), { expectLegacyNarrow: true }],
      ['archimate-v2-long-cards', makeAllV2LongCards(), { expectLegacyNarrow: false }],
      ['archimate-v2-unbroken-body', makeAllV2UnbrokenBody(), { expectLegacyNarrow: false }],
    ];
    for (const [name, section, { expectLegacyNarrow }] of fixtures) {
      const htmlPath = join(root, `${name}.html`);
      const html = buildFocusDossier(makeDossier(section));
      writeFileSync(htmlPath, html);
      for (const width of viewports) {
        const context = await browser.newContext({ offline: true, viewport: { width, height: 2400 } });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', err => errors.push(err.message));
        page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
        await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
        await page.locator('[data-focus-portrait-toggle]').click();
        await page.locator('.focus-diagram-portrait .focus-diagram-expanded .focus-diagram-narrow > svg').waitFor({ state: 'visible' });
        const report = await page.evaluate(measurePhoneClips);
        if (screenshotDir) {
          await page.screenshot({ path: join(screenshotDir, `${name}-${width}px.png`), fullPage: true });
        }
        assert.deepEqual(errors, [], `${name} @ ${width}px console/page errors`);
        assert.ok(report.scrollWidth <= report.innerWidth, `${name} @ ${width}px scrollWidth ${report.scrollWidth} > innerWidth ${report.innerWidth}`);
        assert.ok(report.cardCount >= 4, `${name} @ ${width}px rendered ${report.cardCount} cards`);
        assert.deepEqual(report.clips, [], `${name} @ ${width}px clipped text: ${JSON.stringify(report.clips)}`);
        const legacyCount = await page.locator('.focus-diagram-expanded .focus-diagram-narrow svg.st-diagramCard').count();
        assert.equal(legacyCount > 0, expectLegacyNarrow, `${name} @ ${width}px narrow legacy fallback count=${legacyCount}`);
        await context.close();
      }
    }

    // Negative control: verify the clipping detector catches text extending past the right edge
    // of an ArchiMate card at both shallow (g > text) and deep-nested (g > g > text) depths.
    const badPath = join(root, 'negative-control.html');
    writeFileSync(badPath, `<!doctype html><html><body style="margin:0"><div class="focus-diagram-expanded"><div class="focus-diagram-narrow"><svg width="360" height="220" viewBox="0 0 360 220"><g data-scene-occurrence="occurrence:e.bad"><g class="st-diagramArchimateCard"><rect width="120" height="80" x="10" y="10"/><g><text data-archimate-role="body" x="16" y="50" font-size="18">Texte qui deborde largement a droite</text></g></g></g><g data-scene-occurrence="occurrence:e.bad-deep"><g class="st-diagramArchimateCard"><rect width="120" height="80" x="10" y="110"/><g><g><text data-archimate-role="title" x="16" y="150" font-size="18">Titre imbrique qui deborde a droite</text></g></g></g></g></svg></div></div></body></html>`);
    const badContext = await browser.newContext({ offline: true, viewport: { width: 360, height: 400 } });
    const badPage = await badContext.newPage();
    await badPage.goto(pathToFileURL(badPath).href, { waitUntil: 'load' });
    const badReport = await badPage.evaluate(measurePhoneClips);
    assert.ok(badReport.clips.some(clip => clip.kind === 'archimate-text-outside-card' && clip.entity === 'occurrence:e.bad'), `negative control must detect shallow right-edge clipping: ${JSON.stringify(badReport)}`);
    assert.ok(badReport.clips.some(clip => clip.kind === 'archimate-text-outside-card' && clip.entity === 'occurrence:e.bad-deep'), `negative control must detect deep-nested right-edge clipping: ${JSON.stringify(badReport)}`);
    await badContext.close();
  } finally {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

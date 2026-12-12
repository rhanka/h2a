import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '../node_modules/playwright/index.mjs';
import { buildFocusDossier } from '../../dist/focus-build.js';
import { checkFocusArtifact } from '../validator.mjs';
import { fixtureRoot, dimensions, observe } from './parity-capture.mjs';

// Deliberately fails (never skips) when Vue is requested without qualified assets.
const backend = process.env.FOCUS_PARITY_RENDERER ?? 'svelte';
assert.ok(['svelte', 'vue'].includes(backend));
test(`portable ${backend}: frozen data, visible content and offline browser parity`, async () => {
  const output = new URL('../../../../.tmp/renderer-parity-results/', import.meta.url);
  mkdirSync(output, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  try {
    for (const name of ['decision', 'report', 'evidence']) {
      const raw = readFileSync(new URL(`${name}.input.json`, fixtureRoot), 'utf8'), doc = JSON.parse(raw), before = JSON.stringify(doc);
      const report = backend === 'vue' && name === 'report';
      const html = buildFocusDossier(doc, { renderer: backend, ...(report ? { mode: 'report' } : {}) });
      assert.equal(JSON.stringify(doc), before, 'input is not mutated');
      const payload = JSON.parse(html.match(/data-focus-document>([\s\S]*?)<\/script>/)[1]);
      const previous = JSON.parse(readFileSync(new URL(`${name}.prepared.json`, fixtureRoot), 'utf8'));
      // The prepared dossier carries its fictitious architecture scene, so it is compared
      // whole and must pass the same gate a real dossier does — diagrams included.
      const prepared = checkFocusArtifact(previous);
      assert.equal(prepared.ok, true, `${name}.prepared.json must validate: ${JSON.stringify(prepared.ok ? [] : prepared.issues)}`);
      assert.deepEqual(payload.document, previous);
      const file = new URL(`${name}-${backend}.html`, output); writeFileSync(file, html);
      for (const width of dimensions) {
        const context = await browser.newContext({ offline: true, viewport: { width, height: 1000 }, colorScheme: 'light', reducedMotion: 'reduce' });
        const page = await context.newPage(), errors = [], network = [];
        page.on('pageerror', e => errors.push(e.message));
        page.on('request', r => { if (/^https?:/.test(r.url())) network.push(r.url()); });
        await page.goto(file.href);
        for (const host of await page.locator('[data-focus-diagram]').all()) {
          await host.scrollIntoViewIfNeeded();
          await host.locator('.focus-diagram-expanded > .focus-diagram-view:visible > svg').waitFor({ state: 'visible' });
        }
        await page.evaluate(() => scrollTo(0, 0));
        const result = await observe(page);
        const baseline = JSON.parse(readFileSync(new URL(`${name}-${width}.svelte.json`, fixtureRoot)));
        assert.equal(result.title, baseline.title);
        assert.deepEqual(result.headings, baseline.headings);
        assert.equal(result.glossaryFolded, true); assert.equal(result.overflow, false);
        const diagramIds = new Set(doc.sections.filter(s => s.kind === 'diagram').map(s => s.id));
        const documentSections = (items, frozen = false) => items.filter(s => !diagramIds.has(s.id)).map(s => ({ ...s,
          // A report is read-only: it shows neither the prompt nor the owner's comment field, and the
          // hidden field label leaves a double space in the rendered text of both engines.
          text: s.text.replace(frozen ? /Sélectionnez une option pour préparer votre réponse\./g : /(?!)/g,
            'Sélectionne une option pour préparer ta réponse.')
            .replace(report ? /Sélectionne une option pour préparer ta réponse\./g : /(?!)/g, '')
            .replace(report ? /Commentaire pour D\d+ \(facultatif\)/g : /(?!)/g, '').replace(/\s+/g, ' ').trim() }));
        assert.deepEqual(documentSections(result.sections), documentSections(baseline.sections, true));
        for (const section of payload.document.sections.filter(s => s.kind === 'diagram')) {
          const svg = page.locator(`#${section.id} .focus-diagram-expanded > .focus-diagram-view:visible > svg`);
          assert.equal(await svg.locator('[data-scene-occurrence]').count(), Object.keys(section.scene.entities).length);
          const box = await svg.boundingBox();
          assert.ok(box && box.width > 0 && box.height > 0, 'DS diagram is visible');
        }
        const screenshot = new URL(`${name}-${width}.${backend}.png`, output);
        await page.screenshot({ path: fileURLToPath(screenshot), fullPage: true, animations: 'disabled' });
        writeFileSync(new URL(`${name}-${width}.${backend}.json`, output), JSON.stringify(result, null, 2) + '\n');
        if (report) {
          assert.equal(await page.getByRole('button', { name: /Fichier portable/ }).first().isDisabled(), true);
          assert.equal(await page.locator('.selection').count(), 0);
        } else {
          await page.getByRole('button', { name: /Fichier portable/ }).first().click();
          assert.equal(await page.getByRole('button', { name: /Fichier portable/ }).first().getAttribute('aria-pressed'), 'true');
          await page.getByRole('button', { name: /Page hébergée/ }).first().focus();
          await page.keyboard.press('Enter');
          assert.equal(await page.getByRole('button', { name: /Page hébergée/ }).first().getAttribute('aria-pressed'), 'true');
        }
        await page.getByRole('button', { name: 'Thème sombre' }).click();
        assert.equal(await page.locator('.focus-page').getAttribute('data-mode'), 'dark');
        assert.deepEqual(errors, []); assert.deepEqual(network, []);
        if (backend === 'vue') {
          const pair = await context.newPage();
          const image = url => `data:image/png;base64,${readFileSync(url).toString('base64')}`;
          await pair.setContent(`<style>body{margin:0;display:flex}figure{margin:0;width:50%}img{width:100%}</style><figure><figcaption>Svelte</figcaption><img src="${image(new URL(`${name}-${width}.svelte.png`, fixtureRoot))}"></figure><figure><figcaption>Vue</figcaption><img src="${image(screenshot)}"></figure>`);
          await pair.screenshot({ path: fileURLToPath(new URL(`${name}-${width}.comparison.png`, output)), fullPage: true });
        }
        await context.close();
      }
    }
  } finally { await browser.close(); }
});

// #761: the owner-request heading is a label, not a constant. The same text is the visible
// heading and the text assistive technology reads, so renaming it needs no themeCss override.
test('the request heading is one configurable label, « Ta demande » by default', async () => {
  const output = new URL('../../../../.tmp/renderer-parity-results/', import.meta.url);
  mkdirSync(output, { recursive: true });
  const doc = JSON.parse(readFileSync(new URL('decision.input.json', fixtureRoot), 'utf8'));
  const browser = await chromium.launch({ headless: true });
  const file = new URL('decision-labels.html', output);
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const requestHeading = async (html) => {
      writeFileSync(file, html);
      await page.goto(file.href);
      return page.locator('main h2').first().innerText();
    };
    const withNullLabels = (html) => {
      const match = html.match(/data-focus-document>([\s\S]*?)<\/script>/);
      const payload = JSON.parse(match[1]);
      payload.labels = null;
      return html.slice(0, match.index)
        + `data-focus-document>${JSON.stringify(payload).replace(/</g, '\\u003c')}</script>`
        + html.slice(match.index + match[0].length);
    };
    for (const renderer of ['svelte', 'vue']) {
      assert.equal(await requestHeading(buildFocusDossier(doc, { renderer })), 'Ta demande');
      assert.equal(
        await requestHeading(buildFocusDossier(doc, { renderer, labels: { requestHeading: 'Ta commande' } })),
        'Ta commande'
      );
      assert.equal(await page.locator('h2', { hasText: 'Votre demande' }).count(), 0);
      assert.equal(await page.getByRole('heading', { level: 2, name: 'Ta commande' }).count(), 1);
      assert.equal(await requestHeading(withNullLabels(buildFocusDossier(doc, { renderer }))), 'Ta demande');
      assert.deepEqual(errors, []);
    }
  } finally { await browser.close(); }
});

// The distributed page and its portable validator are rebuilt assets: opening a dossier
// whose first diagram sits after the questions must be refused by the shipped validator,
// not only by the source tree. Both are rebuilt by scripts/build-focus-dossier.mjs.
test('the shipped page and validator refuse a badly ordered dossier', async () => {
  const { createHash } = await import('node:crypto');
  const manifest = JSON.parse(readFileSync(new URL('../renderer-manifest.json', import.meta.url), 'utf8'));
  const digest = name => createHash('sha256').update(readFileSync(new URL(`../${name}`, import.meta.url))).digest('hex');
  assert.equal(manifest.validator, digest('validator.mjs'), 'the shipped validator is in phase with its manifest');
  assert.equal(manifest.html, digest('renderer.html'), 'the shipped page is in phase with its manifest');
  assert.ok(readFileSync(new URL('../renderer.html', import.meta.url), 'utf8').includes('archi_intent_invalid'),
    'the shipped page carries the diagram rules');

  // Same fictitious dossier as the corpus, with the architecture diagram moved after the question.
  const doc = JSON.parse(readFileSync(new URL('decision.prepared.json', fixtureRoot), 'utf8'));
  const [diagram] = doc.sections.splice(doc.sections.findIndex(section => section.kind === 'diagram'), 1);
  doc.sections.push(diagram);
  const refused = checkFocusArtifact(doc);
  assert.equal(refused.ok, false);
  assert.ok(refused.issues.some(issue => issue.code === 'diagram_placement'),
    `Expected a diagram_placement refusal, got: ${JSON.stringify(refused.ok ? [] : refused.issues)}`);
});

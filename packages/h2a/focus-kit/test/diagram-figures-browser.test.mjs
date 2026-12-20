import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { buildFocusDossier } from '../../dist/focus-build.js';
import { source } from './evidence-fixtures.mjs';

// Increment 1 (FABLE-DESIGN §2.1): a diagram section citing a PNG source shows that image
// above its scene, the scene staying the formal fallback, in both renderers.
const chunk = (type, data) => {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
};
const png = (w, h) => {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 1;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc((Math.ceil(w / 8) + 1) * h))), chunk('IEND', Buffer.alloc(0))]);
};
function dossier() {
  const doc = JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url), 'utf8'));
  const fold = JSON.parse(readFileSync(new URL('./fixtures/fold-diagram.section.json', import.meta.url), 'utf8'));
  fold.citationRefs = ['pic'];
  doc.sections.splice(1, 0, fold);
  doc.schemaVersion = 2;
  doc.sources = [{ ...source('shot', png(800, 600), 'image/png'), width: 800, height: 600, alt: 'Capture du diagramme' }];
  doc.citations = [{ id: 'pic', sourceId: 'shot', label: 'Capture', locator: { kind: 'image', caption: 'État observé' } }];
  doc.evidenceGroups = [];
  doc.annexes = [];
  return doc;
}

test('a diagram section citing a PNG shows its image with alt above the scene in both renderers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-diagram-figures-'));
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    for (const renderer of ['svelte', 'vue']) {
      const output = join(root, `${renderer}.html`);
      writeFileSync(output, buildFocusDossier(dossier(), { renderer }));
      const page = await (await browser.newContext({ offline: true, viewport: { width: 1280, height: 900 } })).newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      await page.goto(pathToFileURL(output).href);
      const figure = page.locator('[data-focus-diagram="fold-diagram"]');
      const image = figure.locator('img.focus-diagram-figure-img');
      await image.waitFor();
      assert.equal(await image.getAttribute('alt'), 'Capture du diagramme', `${renderer} alt`);
      assert.equal(await image.getAttribute('width'), '800');
      assert.equal(await image.getAttribute('height'), '600');
      assert.match(await figure.locator('.focus-diagram-figure figcaption').textContent(), /^\[1\] État observé$/, `${renderer} caption`);
      assert.ok(await image.evaluate(i => i.complete && i.naturalWidth === 800), `${renderer} image loads under CSP`);
      const diagram = renderer === 'svelte'
        ? figure.locator('.focus-diagram-mount .st-diagramSceneFigure-viewport').first()
        : figure.locator('.focus-diagram-expanded > .focus-diagram-view:visible > svg');
      await diagram.waitFor();
      const [imgBox, svgBox] = await Promise.all([image.boundingBox(), diagram.boundingBox()]);
      assert.ok(imgBox.y < svgBox.y, `${renderer} image above scene (${imgBox.y} < ${svgBox.y})`);
      assert.deepEqual(errors, [], `${renderer} no errors`);
      await page.close();
    }
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

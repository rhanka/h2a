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

// RULING focus-report-thumbs T1: paired raster evidence renders side by side under the strict report CSP.
const chunk = (type, data) => {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
};
const png = (w, h) => { // decodable 1-bit grayscale PNG
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 1;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc((Math.ceil(w / 8) + 1) * h))), chunk('IEND', Buffer.alloc(0))]);
};
const jpeg = (w, h) => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0, 0xff, 0xd9]);
function report() {
  const doc = JSON.parse(readFileSync(new URL('../../../focus/tests/fixtures/benchmark-report.json', import.meta.url), 'utf8'));
  doc.sources.push({ ...source('ds', png(800, 600), 'image/png'), width: 800, height: 600, alt: 'Rendu <b>gauche</b>' }, { ...source('sparx', png(800, 600), 'image/png'), width: 800, height: 600, alt: 'Rendu Sparx' });
  doc.citations.push({ id: 'cds', sourceId: 'ds', label: 'Gauche', locator: { kind: 'image', caption: 'Gauche' } },
    { id: 'csp', sourceId: 'sparx', label: 'Sparx', locator: { kind: 'image', caption: 'Sparx' } });
  doc.evidenceGroups.push({ id: 'pair', summary: 'En bref : paire gauche et droite.', citationRefs: ['cds', 'csp', 'cds'], sourceRefs: ['ds', 'sparx'] });
  for (let i = 0; i < 13; i++) {
    const kinds = [['image/png', png(300 + i, 200)], ['image/jpeg', jpeg(300 + i, 200)]];
    kinds.forEach(([type, bytes], k) => {
      doc.sources.push({ ...source(`m${i}${k}`, bytes, type), width: 300 + i, height: 200, alt: `Multi ${i}-${k}` });
      doc.citations.push({ id: `cm${i}${k}`, sourceId: `m${i}${k}`, label: `Multi ${i}-${k}`, locator: { kind: 'image', caption: 'm' } });
    });
    doc.evidenceGroups.push({ id: `multi${i}`, summary: 'Paire.', citationRefs: [`cm${i}0`, `cm${i}1`], sourceRefs: [`m${i}0`, `m${i}1`] });
  }
  return doc;
}

test('report mode shows each pair of raster evidence side by side at 412 and 1440 px', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-thumbs-'));
  let browser;
  try {
    const output = join(root, 'report.html');
    writeFileSync(output, buildFocusDossier(report(), { renderer: 'vue', mode: 'report' }));
    browser = await chromium.launch({ headless: true });
    for (const width of [412, 1440]) {
      const page = await (await browser.newContext({ offline: true, viewport: { width, height: 900 } })).newPage(), errors = [];
      page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      await page.goto(pathToFileURL(output).href);
      const images = page.locator('.evidence-thumbs img[alt^="Rendu"]');
      await images.first().evaluate(e => e.scrollIntoView()); // lazy: no box until near the viewport
      await images.first().waitFor();
      assert.equal(await images.count(), 2, 'one thumbnail per source, none per repeated citation');
      assert.deepEqual(await images.evaluateAll(list => list.map(i => i.alt)), ['Rendu <b>gauche</b>', 'Rendu Sparx']);
      assert.equal(await page.locator('.evidence-thumbs b').count(), 0);
      assert.ok(await images.evaluateAll(list => list.every(i => i.complete && i.naturalWidth === 800)), 'data: images load under the CSP');
      const [a, b] = await images.evaluateAll(list => list.map(i => i.getBoundingClientRect().toJSON()));
      assert.ok(Math.abs(a.y - b.y) < 2 && a.right <= b.left + 1, `side by side at ${width}px`);
      assert.ok(a.width <= 360 && a.height <= 240 && a.width >= 100, `readable size ${a.width}x${a.height}`);
      const multi = page.locator('.evidence-thumbs img[alt^="Multi"]');
      assert.deepEqual(await multi.evaluateAll(list => list.map(i => i.alt)), Array.from({ length: 26 }, (_, n) => `Multi ${n >> 1}-${n & 1}`), '26 images in order');
      assert.deepEqual(await page.locator('.evidence-thumbs figure:has(img[alt^="Multi"]) figcaption').allTextContents().then(l => l.every(c => /^\[\d+\] Multi \d+-[01]$/.test(c))), true, 'captions numbered');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `no horizontal overflow at ${width}px`);
      assert.ok(await page.locator('.evidence-thumbs').evaluateAll(list => list.every(e => e.getBoundingClientRect().right <= window.innerWidth + 1)), 'confined');
      assert.deepEqual(errors, []);
    }
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('decision mode shows no evidence thumbnails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'focus-thumbs-'));
  let browser;
  try {
    const output = join(root, 'decision.html');
    writeFileSync(output, buildFocusDossier(report(), { renderer: 'vue', mode: 'decision' }));
    browser = await chromium.launch({ headless: true });
    const page = await (await browser.newContext({ offline: true })).newPage();
    await page.goto(pathToFileURL(output).href);
    await page.locator('[data-renderer="vue"]').waitFor();
    assert.equal(await page.locator('.evidence-thumbs').count(), 0);
  } finally { await browser?.close(); rmSync(root, { recursive: true, force: true }); }
});

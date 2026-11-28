import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { chromium } from '../node_modules/playwright/index.mjs';
import { buildFocusDossier } from '../../dist/focus-build.js';

const kit = new URL('../', import.meta.url);
const assets = new URL('artifact-shared/', kit);
const manifestBytes = readFileSync(new URL('manifest.json', assets));
const manifest = JSON.parse(manifestBytes);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fixtures = [
  ['ecosystem', new URL('dossier.evidence.template.json', kit)],
  ['STE100', process.env.FOCUS_STE100_FIXTURE],
  ['GraphLM', process.env.FOCUS_GRAPHLM_FIXTURE],
].filter(([, path]) => path);

test('shared engine files match the pinned byte counts and SHA-256 digests', () => {
  assert.equal(manifest.schemaVersion, 1);
  for (const { path, bytes, sha256: expected } of manifest.files) {
    assert.match(path, /^[\w-]+\.(js|css)$/);
    const content = readFileSync(new URL(path, assets));
    assert.ok(bytes > 0 && bytes <= 60_000, path);
    assert.equal(content.length, bytes);
    assert.equal(sha256(content), expected);
  }
});

test('bare Mermaid edges are accepted only by the parity fixture opt-in', () => {
  const doc = JSON.parse(readFileSync(new URL('dossier.template.json', kit)));
  const diagram = doc.sections.find(section => section.kind === 'diagram');
  delete diagram.scene;
  diagram.source = 'flowchart LR\nfirst["First"]\nsecond["Second"]\nfirst --> second';
  assert.throws(() => buildFocusDossier(doc), /Unsupported flowchart line: first --> second/);
  assert.match(buildFocusDossier(doc, { allowUnlabeledEdges: true }), /relation:first.second/);
});

async function observe(context, url, title) {
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { level: 1, name: title, exact: true }).waitFor();
    assert.equal(await page.title(), title);
    await page.locator('.ds-diagram-stage svg').first().waitFor({ state: 'attached' });
    const snapshots = [];
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const snapshot = await page.evaluate(() => ({
        dom: document.getElementById('app').outerHTML,
        css: [...document.styleSheets].flatMap(sheet => [...sheet.cssRules].map(rule => rule.cssText)),
      }));
      await page.getByRole('button', { name: 'Thème sombre' }).click();
      const darkDom = await page.locator('#app').evaluate(app => app.outerHTML);
      snapshots.push({ width, ...snapshot, darkDom });
      await page.getByRole('button', { name: 'Thème clair' }).click();
    }
    return snapshots;
  } finally { await page.close(); }
}

test('relative engine modules render the exact standalone Focus DOM and styles', async t => {
  const routes = new Map(manifest.files.map(({ path }) => [
    '/nested/dossier/focus-engine/' + path,
    [path.endsWith('.js') ? 'text/javascript' : 'text/css', readFileSync(new URL(path, assets))],
  ]));
  const server = createServer((req, res) => {
    const file = routes.get(req.url);
    if (!file) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': file[0] + '; charset=utf-8' }).end(file[1]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());

  for (const [name, path] of fixtures) {
    const source = readFileSync(path);
    const doc = JSON.parse(source);
    const options = { allowUnlabeledEdges: name === 'STE100' };
    const standalone = buildFocusDossier(doc, options);
    const shared = buildFocusDossier(doc, { ...options, target: 'artifact-shared' });
    assert.equal(shared.includes(sha256(manifestBytes)), true);
    assert.doesNotMatch(shared, /<!doctype|<html\b|<head\b|<body\b|<svg\b/i);
    const payload = JSON.parse(shared.match(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/)[1]);
    assert.deepEqual(payload, doc);
    assert.ok(Buffer.byteLength(shared) < Buffer.byteLength(JSON.stringify(doc, null, 1)) + 2048);
    routes.set('/standalone.html', ['text/html', standalone]);
    routes.set('/nested/dossier/index.html', ['text/html',
      '<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body>' + shared + '</body></html>']);

    const context = await browser.newContext({ viewport: { width: 390, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
    try {
      const failures = [];
      const requests = new Set();
      context.on('page', page => page.on('pageerror', error => failures.push(error.message)));
      context.on('request', req => requests.add(req.url()));
      context.on('requestfailed', req => failures.push(req.url()));
      context.on('response', res => { if (!res.ok()) failures.push(res.url()); });
      const references = await observe(context, origin + '/standalone.html', doc.title);
      const actuals = await observe(context, origin + '/nested/dossier/index.html', doc.title);
      assert.deepEqual(failures, []);
      for (const { path } of manifest.files) assert.ok(requests.has(origin + '/nested/dossier/focus-engine/' + path), path);
      assert.ok([...requests].every(url => url.startsWith(origin + '/')));
      for (const [i, actual] of actuals.entries()) {
        const reference = references[i], width = actual.width;
        assert.equal(sha256(actual.dom), sha256(reference.dom), `${name} at ${width}px`);
        assert.ok(actual.dom === reference.dom);
        assert.equal(actual.css.length, reference.css.length);
        const difference = actual.css.findIndex((rule, index) => rule !== reference.css[index]);
        assert.equal(difference, -1, `CSS rule ${difference}: ${actual.css[difference]?.slice(0, 160)} vs ${reference.css[difference]?.slice(0, 160)}`);
        assert.ok(actual.darkDom === reference.darkDom, 'interactive theme parity');
        t.diagnostic(JSON.stringify({ name, width, sourceSha256: sha256(source), pageBytes: Buffer.byteLength(shared),
          standaloneBytes: Buffer.byteLength(standalone), domBytes: Buffer.byteLength(actual.dom), domSha256: sha256(actual.dom) }));
      }
    } finally { await context.close(); }
  }
});
